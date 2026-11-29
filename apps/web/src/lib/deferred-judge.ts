import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { runNativeJudge } from './native-judge';
import { judgementSelect, sameJudgement } from './contest-judgement';

const LEASE_MS = 11 * 60_000;
const RETRY_MS = 15_000;
const availableLease = (now: Date) => ({ OR: [{ judgeClaimedAt: null }, { judgeClaimedAt: { lt: new Date(+now - LEASE_MS) } }] });
const retryAt = () => new Date(Date.now() - LEASE_MS + RETRY_MS);

function contestQueue(now: Date, examId?: string): Prisma.ContestSubmissionWhereInput {
  return {
    ...(examId ? { examId } : {}), status: { not: 30 }, deferredJudge: true, hydroRecordId: null,
    problem: { sourceDeleted: false, nativeRevisionId: { not: null } },
    AND: [
      { OR: [{ isHistoricalCopy: false }, { judgeForced: true }] },
      { OR: [
        { judgeForced: true },
        { problem: { problemType: { notIn: ['objective', 'submit_answer'] } } },
        { problem: { problemType: { in: ['objective', 'submit_answer'] } }, exam: { OR: [
          { contestRule: 'KS' },
          { showObjectiveScore: true, contestRule: { notIn: ['OI', 'LANQIAO', 'KS'] } },
          { endAt: { lte: now } },
        ] } },
      ] },
    ],
  };
}

async function judgeContestSubmission(id: string) {
  const judgeClaimedAt = new Date();
  const judgeWriteToken = randomUUID();
  const sameLease = { id, status: { not: 30 }, judgeClaimedAt, hydroRecordId: null as null };
  const currentWhere = { ...sameLease, judgeWriteToken };
  const claim = await prisma.contestSubmission.updateMany({
    where: { id, AND: [contestQueue(judgeClaimedAt), availableLease(judgeClaimedAt)] },
    data: { judgeClaimedAt, judgeWriteToken },
  });
  if (!claim.count) return;
  try {
    const submission = await prisma.contestSubmission.findFirst({
      where: { ...currentWhere, AND: [contestQueue(new Date())] },
      select: { ...judgementSelect, code: true, problem: { select: { nativeRevisionId: true } } },
    });
    if (!submission?.problem.nativeRevisionId) {
      await prisma.contestSubmission.updateMany({ where: currentWhere, data: { judgeClaimedAt: null } });
      return;
    }
    const result = await runNativeJudge(id, submission.problem.nativeRevisionId, submission.lang, submission.code);
    const data = { ...result, deferredJudge: false, judgeForced: false, judgeClaimedAt: null, judgeError: null, judgeWriteToken: randomUUID() };
    const saved = await prisma.contestSubmission.updateMany({ where: currentWhere, data });
    if (saved.count) return;
    // Manual grading changes the token while preserving this lease and result.
    // Only adopt that token for an unchanged judgement for the same claimed job.
    const current = await prisma.contestSubmission.findFirst({ where: sameLease, select: { ...judgementSelect, judgeWriteToken: true } });
    if (current && sameJudgement(submission, current)) {
      await prisma.contestSubmission.updateMany({ where: { ...sameLease, judgeWriteToken: current.judgeWriteToken }, data });
    }
  } catch (error) {
    await prisma.contestSubmission.updateMany({ where: sameLease, data: {
      judgeError: error instanceof Error ? error.message.slice(0, 1000) : '本地测评暂不可用', judgeClaimedAt: retryAt(),
    } });
  }
}

const standaloneQueue = { nativeRevisionId: { not: null }, judgeAt: null, status: { in: [0, 20, 21, 22] } } satisfies Prisma.ProblemSubmissionWhereInput;

async function judgeStandaloneSubmission(id: string) {
  const judgeClaimedAt = new Date();
  const judgeWriteToken = randomUUID();
  const claim = await prisma.problemSubmission.updateMany({
    where: { id, ...standaloneQueue, ...availableLease(judgeClaimedAt) }, data: { judgeClaimedAt, judgeWriteToken },
  });
  if (!claim.count) return;
  const where = { id, judgeClaimedAt, judgeWriteToken, judgeAt: null };
  try {
    const row = await prisma.problemSubmission.findFirst({ where, select: { nativeRevisionId: true, lang: true, code: true } });
    if (!row?.nativeRevisionId) return;
    const result = await runNativeJudge(id, row.nativeRevisionId, row.lang, row.code);
    await prisma.problemSubmission.updateMany({ where, data: { ...result, judgeClaimedAt: null, judgeWriteToken: randomUUID() } });
  } catch {
    await prisma.problemSubmission.updateMany({ where, data: { judgeClaimedAt: retryAt() } });
  }
}

/** One judgement at a time shares the runner between trial use and exams. */
export async function judgeDeferredSubmissions(examId?: string) {
  const now = new Date();
  const byCreatedAt = [{ createdAt: 'asc' }, { id: 'asc' }] as const;
  const select = { id: true, createdAt: true };
  const [contest, trial] = await Promise.all([
    prisma.contestSubmission.findFirst({
      where: { AND: [contestQueue(now, examId), availableLease(now)] }, select, orderBy: [...byCreatedAt],
    }),
    examId ? null : prisma.problemSubmission.findFirst({
      where: { ...standaloneQueue, ...availableLease(now) }, select, orderBy: [...byCreatedAt],
    }),
  ]);
  if (contest && (!trial || contest.createdAt <= trial.createdAt)) await judgeContestSubmission(contest.id);
  else if (trial) await judgeStandaloneSubmission(trial.id);
}

const worker = globalThis as typeof globalThis & {
  deferredJudgeTimer?: ReturnType<typeof setInterval>;
  deferredJudgeTask?: Promise<void>;
};

export function triggerDeferredJudge() {
  if (worker.deferredJudgeTask) return worker.deferredJudgeTask;
  const task = judgeDeferredSubmissions()
    .catch(error => console.error('Native judge queue failed', error instanceof Error ? error.message : 'Unknown error'))
    .finally(() => { if (worker.deferredJudgeTask === task) delete worker.deferredJudgeTask; });
  worker.deferredJudgeTask = task;
  return task;
}

export function startDeferredJudgeWorker() {
  if (worker.deferredJudgeTimer) return;
  worker.deferredJudgeTimer = setInterval(() => { void triggerDeferredJudge(); }, 1000);
  worker.deferredJudgeTimer.unref();
}
