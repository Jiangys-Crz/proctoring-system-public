import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { runNativeJudge } from './native-judge';
import { getNativeJudgeSettings, type NativeJudgeNode } from './native-judge-settings';
import { probeNativeJudgeNode } from './native-judge-node';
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

async function judgeContestSubmission(node: NativeJudgeNode, id: string) {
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
    const result = await runNativeJudge(node, id, submission.problem.nativeRevisionId, submission.lang, submission.code);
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

async function judgeStandaloneSubmission(node: NativeJudgeNode, id: string) {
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
    const result = await runNativeJudge(node, id, row.nativeRevisionId, row.lang, row.code);
    await prisma.problemSubmission.updateMany({ where, data: { ...result, judgeClaimedAt: null, judgeWriteToken: randomUUID() } });
  } catch {
    await prisma.problemSubmission.updateMany({ where, data: { judgeClaimedAt: retryAt() } });
  }
}

const worker = globalThis as typeof globalThis & {
  deferredJudgeTimer?: ReturnType<typeof setInterval>;
  deferredJudgeTask?: Promise<void>;
  deferredJudgeActive?: Map<string, Promise<void>>;
  deferredJudgeCursor?: number;
};
const active = worker.deferredJudgeActive ??= new Map();
const configuredParallelism = Number(process.env.NATIVE_JUDGE_MAX_IN_FLIGHT || 4);
const maxInFlight = Number.isInteger(configuredParallelism) && configuredParallelism >= 1 && configuredParallelism <= 32 ? configuredParallelism : 4;

async function dispatchAvailable(examId?: string) {
  if (active.size >= maxInFlight) return [];
  const { nodes, revision } = await getNativeJudgeSettings();
  const enabled = nodes.filter(node => node.enabled);
  if (!enabled.length) return [];
  // Rotate the first available worker across the configured pool.
  const cursor = (worker.deferredJudgeCursor || 0) % enabled.length;
  const ordered = [...enabled.slice(cursor), ...enabled.slice(0, cursor)];
  const idle = ordered.filter(node => !active.has(node.baseUrl));
  const probes = await Promise.all(idle.map(node => probeNativeJudgeNode(node)));
  const working = idle.filter((node, index) => probes[index].state === 'ready' && !active.has(node.baseUrl))
    .slice(0, maxInFlight - active.size);
  if (!working.length || (await getNativeJudgeSettings()).revision !== revision) return [];

  const now = new Date();
  const byCreatedAt = [{ createdAt: 'asc' }, { id: 'asc' }] as const;
  const select = { id: true, createdAt: true };
  const [contests, trials] = await Promise.all([
    prisma.contestSubmission.findMany({
      where: { AND: [contestQueue(now, examId), availableLease(now)] }, select, orderBy: [...byCreatedAt], take: working.length,
    }),
    examId ? [] : prisma.problemSubmission.findMany({
      where: { ...standaloneQueue, ...availableLease(now) }, select, orderBy: [...byCreatedAt], take: working.length,
    }),
  ]);
  const jobs = [
    ...contests.map(job => ({ ...job, run: judgeContestSubmission })),
    ...trials.map(job => ({ ...job, run: judgeStandaloneSubmission })),
  ].sort((a, b) => +a.createdAt - +b.createdAt || a.id.localeCompare(b.id));

  const dispatched: Promise<void>[] = [];
  for (const node of working) {
    if (active.size >= maxInFlight || !jobs.length) break;
    if (active.has(node.baseUrl)) continue;
    const job = jobs.shift()!;
    const run = job.run(node, job.id).catch(error => {
      console.error('Native judge job failed', error instanceof Error ? error.name : 'Unknown error');
    }).finally(() => {
      if (active.get(node.baseUrl) === run) active.delete(node.baseUrl);
      if (worker.deferredJudgeTimer) void triggerDeferredJudge();
    });
    active.set(node.baseUrl, run);
    worker.deferredJudgeCursor = (enabled.indexOf(node) + 1) % enabled.length;
    dispatched.push(run);
  }
  return dispatched;
}

export async function judgeDeferredSubmissions(examId?: string) {
  await Promise.all(await dispatchAvailable(examId));
}

export function triggerDeferredJudge() {
  if (worker.deferredJudgeTask) return worker.deferredJudgeTask;
  // Only the scan is shared. Completion on a fast node can schedule its next
  // job while other nodes continue judging.
  const task = dispatchAvailable()
    .then(() => {})
    .catch(error => console.error('Native judge queue failed', error instanceof Error ? error.name : 'Unknown error'))
    .finally(() => { if (worker.deferredJudgeTask === task) delete worker.deferredJudgeTask; });
  worker.deferredJudgeTask = task;
  return task;
}

export function startDeferredJudgeWorker() {
  if (worker.deferredJudgeTimer) return;
  worker.deferredJudgeTimer = setInterval(() => { void triggerDeferredJudge(); }, 1000);
  worker.deferredJudgeTimer.unref();
}
