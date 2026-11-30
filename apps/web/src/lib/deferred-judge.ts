import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { NativeJudgeBusyError, runNativeJudge } from './native-judge';
import { getNativeJudgeSettings, type NativeJudgeNode } from './native-judge-settings';
import { cachedNativeJudgeHealth, nativeJudgeCapacity, nativeJudgeNodeCoolingDown, probeNativeJudgeNode } from './native-judge-node';
import { judgementSelect, sameJudgement } from './contest-judgement';

const LEASE_MS = 11 * 60_000;
const RETRY_MS = 15_000;
const availableLease = (now: Date) => ({ OR: [{ judgeClaimedAt: null }, { judgeClaimedAt: { lt: new Date(+now - LEASE_MS) } }] });
const retryAt = (error: unknown) => new Date(Date.now() - LEASE_MS
  + (error instanceof NativeJudgeBusyError ? error.delayMs + Math.floor(Math.random() * 1000) : RETRY_MS));

function contestQueue(now: Date, examId?: string): Prisma.ContestSubmissionWhereInput {
  return {
    ...(examId ? { examId } : {}), status: { not: 30 }, deferredJudge: true, hydroRecordId: null,
    problem: { sourceDeleted: false, nativeRevisionId: { not: null } },
    exam: { platform: 'HYDRO' },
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
  if (!claim.count) return false;
  try {
    const submission = await prisma.contestSubmission.findFirst({
      where: { ...currentWhere, AND: [contestQueue(new Date())] },
      select: { ...judgementSelect, code: true, answerFile: { select: { content: true } }, problem: { select: { nativeRevisionId: true } } },
    });
    if (!submission?.problem.nativeRevisionId) {
      await prisma.contestSubmission.updateMany({ where: currentWhere, data: { judgeClaimedAt: null } });
      return true;
    }
    const result = await runNativeJudge(node, id, submission.problem.nativeRevisionId, submission.lang, submission.code, submission.answerFile?.content);
    const data = { ...result, deferredJudge: false, judgeForced: false, judgeClaimedAt: null, judgeError: null, judgeWriteToken: randomUUID() };
    const saved = await prisma.contestSubmission.updateMany({ where: currentWhere, data });
    if (saved.count) return true;
    // Manual grading changes the token while preserving this lease and result.
    // Only adopt that token for an unchanged judgement for the same claimed job.
    const current = await prisma.contestSubmission.findFirst({ where: sameLease, select: { ...judgementSelect, judgeWriteToken: true } });
    if (current && sameJudgement(submission, current)) {
      await prisma.contestSubmission.updateMany({ where: { ...sameLease, judgeWriteToken: current.judgeWriteToken }, data });
    }
  } catch (error) {
    await prisma.contestSubmission.updateMany({ where: sameLease, data: {
      judgeError: error instanceof Error ? error.message.slice(0, 1000) : '本地测评暂不可用', judgeClaimedAt: retryAt(error),
    } });
  }
  return true;
}

const standaloneQueue = { nativeRevisionId: { not: null }, judgeAt: null, status: { in: [0, 20, 21, 22] } } satisfies Prisma.ProblemSubmissionWhereInput;

async function judgeStandaloneSubmission(node: NativeJudgeNode, id: string) {
  const judgeClaimedAt = new Date();
  const judgeWriteToken = randomUUID();
  const claim = await prisma.problemSubmission.updateMany({
    where: { id, ...standaloneQueue, ...availableLease(judgeClaimedAt) }, data: { judgeClaimedAt, judgeWriteToken },
  });
  if (!claim.count) return false;
  const where = { id, judgeClaimedAt, judgeWriteToken, judgeAt: null };
  try {
    const row = await prisma.problemSubmission.findFirst({ where, select: { nativeRevisionId: true, lang: true, code: true, answerFile: { select: { content: true } } } });
    if (!row?.nativeRevisionId) return true;
    const result = await runNativeJudge(node, id, row.nativeRevisionId, row.lang, row.code, row.answerFile?.content);
    await prisma.problemSubmission.updateMany({ where, data: { ...result, judgeClaimedAt: null, judgeWriteToken: randomUUID() } });
  } catch (error) {
    await prisma.problemSubmission.updateMany({ where, data: { judgeClaimedAt: retryAt(error) } });
  }
  return true;
}

const worker = globalThis as typeof globalThis & {
  deferredJudgeTimer?: ReturnType<typeof setTimeout>;
  deferredJudgeRunning?: boolean;
  deferredJudgePollDelay?: number;
  deferredJudgeTask?: Promise<void>;
  deferredJudgeActiveByNode?: Map<string, number>;
  deferredJudgeCursor?: number;
};
const active = worker.deferredJudgeActiveByNode ??= new Map<string, number>();
const maxWebDispatches = 32;
const configuredParallelism = Number(process.env.NATIVE_JUDGE_MAX_IN_FLIGHT || maxWebDispatches);
const maxInFlight = Number.isInteger(configuredParallelism) && configuredParallelism >= 1 && configuredParallelism <= maxWebDispatches
  ? configuredParallelism : maxWebDispatches;

const activeOnNode = (node: NativeJudgeNode) => active.get(node.baseUrl) ?? 0;
const activeCount = () => [...active.values()].reduce((total, count) => total + count, 0);
function availableSlots(node: NativeJudgeNode) {
  const health = cachedNativeJudgeHealth(node);
  if (health.state !== 'ready' || !health.testlibComparatorsOnly || !health.answerFileUpload || nativeJudgeNodeCoolingDown(node)) return 0;
  return Math.max(0, nativeJudgeCapacity(node, health) - activeOnNode(node));
}

async function dispatchAvailable(examId?: string) {
  if (activeCount() >= maxInFlight) return [];
  const { nodes, revision } = await getNativeJudgeSettings();
  const enabled = nodes.filter(node => node.enabled);
  if (!enabled.length) return [];
  // Rotate the first available worker across the configured pool.
  const cursor = (worker.deferredJudgeCursor || 0) % enabled.length;
  const ordered = [...enabled.slice(cursor), ...enabled.slice(0, cursor)];
  const candidates = ordered.filter(node => activeOnNode(node) < node.concurrency && !nativeJudgeNodeCoolingDown(node));
  // Refresh nodes that can accept work without waiting for an offline peer.
  const probing = candidates.map(node => ({ node, probe: probeNativeJudgeNode(node) }));
  if (!candidates.some(node => availableSlots(node) > 0) && probing.length) {
    await Promise.any(probing.map(async ({ node, probe }) => {
      await probe;
      if (!availableSlots(node)) throw new Error('Judge worker has no available slot');
    })).catch(() => {});
  }

  const ready = candidates.map(node => ({ node, free: availableSlots(node) })).filter(entry => entry.free > 0);
  const slots: NativeJudgeNode[] = [];
  const maxSlots = maxInFlight - activeCount();
  // Spread the queue over ready nodes before assigning a second slot to a node.
  for (let index = 0; ready.length && slots.length < maxSlots;) {
    const entry = ready[index];
    slots.push(entry.node);
    if (--entry.free === 0) ready.splice(index, 1);
    else index++;
    if (index === ready.length) index = 0;
  }
  if (!slots.length) return [];

  const now = new Date();
  const byCreatedAt = [{ createdAt: 'asc' }, { id: 'asc' }] as const;
  const select = { id: true, createdAt: true };
  // Keep a small ordered reserve for claims lost to another Web process.
  const take = slots.length * 2;
  const [contests, trials] = await Promise.all([
    prisma.contestSubmission.findMany({
      where: { AND: [contestQueue(now, examId), availableLease(now)] }, select, orderBy: [...byCreatedAt], take,
    }),
    examId ? [] : prisma.problemSubmission.findMany({
      where: { ...standaloneQueue, ...availableLease(now) }, select, orderBy: [...byCreatedAt], take,
    }),
  ]);
  const jobs = [
    ...contests.map(job => ({ ...job, run: judgeContestSubmission })),
    ...trials.map(job => ({ ...job, run: judgeStandaloneSubmission })),
  ].sort((a, b) => +a.createdAt - +b.createdAt || a.id.localeCompare(b.id));

  if ((await getNativeJudgeSettings()).revision !== revision) return [];
  const dispatched: Promise<void>[] = [];
  const dispatchLimit = maxInFlight - activeCount();
  for (const node of slots) {
    if (dispatched.length >= dispatchLimit || !jobs.length) break;
    if (!availableSlots(node)) continue;
    active.set(node.baseUrl, activeOnNode(node) + 1);
    const run = (async () => {
      const first = jobs.shift()!;
      if (await first.run(node, first.id)) return;
      const fallback = jobs.shift();
      if (fallback) await fallback.run(node, fallback.id);
    })().catch(error => {
      console.error('Native judge job failed', error instanceof Error ? error.name : 'Unknown error');
    }).finally(() => {
      const remaining = activeOnNode(node) - 1;
      if (remaining > 0) active.set(node.baseUrl, remaining);
      else active.delete(node.baseUrl);
      if (worker.deferredJudgeRunning) void triggerDeferredJudge();
    });
    worker.deferredJudgeCursor = (enabled.indexOf(node) + 1) % enabled.length;
    dispatched.push(run);
  }
  return dispatched;
}

export async function judgeDeferredSubmissions(examId?: string) {
  await Promise.all(await dispatchAvailable(examId));
}

function scheduleDeferredJudgePoll(delay: number) {
  clearTimeout(worker.deferredJudgeTimer);
  worker.deferredJudgeTimer = setTimeout(() => { void scanDeferredJudge(true); }, delay);
  worker.deferredJudgeTimer.unref();
}

function scanDeferredJudge(background: boolean) {
  if (worker.deferredJudgeTask) return worker.deferredJudgeTask;
  // Direct submit/rejudge notifications dispatch immediately. Only the
  // fallback scan backs off when there is no work, including on other Web instances.
  let dispatched = 0;
  const task = dispatchAvailable()
    .then(jobs => { dispatched = jobs.length; })
    .catch(error => console.error('Native judge queue failed', error instanceof Error ? error.name : 'Unknown error'))
    .finally(() => {
      if (worker.deferredJudgeTask !== task) return;
      delete worker.deferredJudgeTask;
      if (!worker.deferredJudgeRunning) return;
      const current = worker.deferredJudgePollDelay ?? 1000;
      const next = !background || dispatched || active.size ? 1000 : Math.min(5000, current * 2);
      worker.deferredJudgePollDelay = next;
      const jitter = next > 1000 ? Math.floor(Math.random() * 200) : 0;
      scheduleDeferredJudgePoll(next - jitter);
    });
  worker.deferredJudgeTask = task;
  return task;
}

export function triggerDeferredJudge() {
  return scanDeferredJudge(false);
}

export function startDeferredJudgeWorker() {
  if (worker.deferredJudgeRunning) return;
  worker.deferredJudgeRunning = true;
  scheduleDeferredJudgePoll(1000);
}
