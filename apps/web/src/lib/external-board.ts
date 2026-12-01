import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { getExternalLoginSettings, getHydroSettings } from './settings';
import { publicTestExamId } from './public-test';
import { ExternalBoardCredentialError, ExternalBoardPayloadError, externalBoardEndpoint, externalBoardFallbackKey, externalBoardProblem, externalBoardScanSince, externalBoardSubmission, serializeExternalBoardPayload } from './external-board-payload';
import { appendExternalBoardLog } from './external-board-log';
import { externalBoardTransaction } from './external-board-transaction';
import { readNovaJudgeBoard } from './novajudge-board';
import { HydroBoardError, readHydroBoardPage } from './hydro-board';

const SCHEDULER_MS = 1_000;
const UNCONFIGURED_POLL_MS = 5_000;
const MAX_ACTIVE_BOARDS = 2;
const LEASE_MS = 60_000;
const RECEIVER_TIMEOUT_MS = 20_000;
const RENEW_WITHIN_MS = RECEIVER_TIMEOUT_MS + 10_000;
const BATCH_SIZE = 50;
const SCAN_PAGE_SIZE = 250;
const MAX_BATCH_BYTES = 1_000_000;
const CODE_READ_WIDTH = 4;
const referenceFields = { id: true, createdAt: true, updatedAt: true, candidateId: true, problemId: true, status: true, statusText: true,
  judgeAt: true, score: true, manualScore: true, lang: true, time: true, memory: true } as const;
type BoardReference = Prisma.ContestSubmissionGetPayload<{ select: typeof referenceFields }>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Checkpoint = { remoteId: string; payloadHash: string };
type NovaScan = Awaited<ReturnType<typeof readNovaJudgeBoard>>;
class PushStopped extends Error {}
class PushError extends Error {}
const worker = globalThis as typeof globalThis & {
  externalBoardTimer?: ReturnType<typeof setInterval>;
  externalBoardIdleUntil?: number;
  externalBoardTask?: Promise<void>;
  externalBoardDispatch?: Promise<Promise<void>[]>;
  externalBoardActive?: Map<string, Promise<void>>;
  externalBoardControllers?: Map<string, AbortController>;
  externalBoardNovaScans?: Map<string, { key: string; expiresAt: number; board: NovaScan }>;
};

export function cancelExternalBoardPush(examId: string) {
  worker.externalBoardControllers?.get(examId)?.abort();
  worker.externalBoardNovaScans?.delete(examId);
}

async function readNovaScan(exam: Parameters<typeof readNovaJudgeBoard>[0], signal: AbortSignal, usernames: Set<string>, until: Date, configHash: string): Promise<NovaScan> {
  const scans = worker.externalBoardNovaScans ??= new Map();
  const key = `${configHash}:${+until}`;
  const now = Date.now();
  for (const [id, entry] of scans) if (entry.expiresAt <= now) scans.delete(id);
  const cached = scans.get(exam.id);
  if (cached?.key === key) return cached.board;
  const board = await readNovaJudgeBoard(exam, signal, usernames, until);
  signal.throwIfAborted();
  if (board.records.length <= 20_000 && board.records.reduce((total, record) => total + record.payload.code.length, 0) <= 4_000_000) {
    if (!cached && scans.size >= 4) scans.delete(scans.keys().next().value!);
    scans.set(exam.id, { key, board, expiresAt: Date.now() + 30_000 });
  }
  return board;
}

function nextNovaRecord(records: NovaScan['records'], cursor: string) {
  let low = 0, high = records.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (records[middle].remoteId <= cursor) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** One bounded batch per exam; checkpoints survive restarts and failed POSTs. */
export async function pushExternalBoard(examId: string) {
  const startedAt = Date.now();
  const now = new Date();
  const exam = await prisma.exam.findUnique({ where: { id: examId }, select: {
    id: true, startAt: true, endAt: true, contestRule: true, platform: true, platformBaseUrl: true, platformContestId: true,
    novaJudgeApiKey: true, novaJudgeTimezone: true, hydroBrowserApiKey: true,
    externalBoardEnabled: true, externalBoardBaseUrl: true, externalBoardApiKey: true, externalBoardEventId: true, externalBoardIntervalSeconds: true,
  } });
  if (!exam?.externalBoardEnabled || !exam.externalBoardBaseUrl || !exam.externalBoardEventId || exam.id === await publicTestExamId()) return;
  const intervalMs = exam.externalBoardIntervalSeconds * 1000;
  const retryMs = Math.max(intervalMs, 30_000);
  const token = randomUUID();
  const claimed = await externalBoardTransaction(examId, async tx => {
    await tx.externalBoardSync.upsert({ where: { examId }, create: { examId }, update: {} });
    return tx.externalBoardSync.updateMany({ where: {
      examId, exam: { externalBoardEnabled: true, externalBoardBaseUrl: exam.externalBoardBaseUrl, externalBoardEventId: exam.externalBoardEventId, externalBoardApiKey: exam.externalBoardApiKey, externalBoardIntervalSeconds: exam.externalBoardIntervalSeconds },
      AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }],
    }, data: { leaseToken: token, leaseUntil: new Date(+now + LEASE_MS) } });
  });
  if (!claimed.count) return;
  const controller = new AbortController();
  let leaseUntil = +now + LEASE_MS;
  worker.externalBoardControllers ??= new Map();
  worker.externalBoardControllers.set(examId, controller);
  const ownsLease = { examId, leaseToken: token };
  let problemCount = 0, submissionCount = 0;
  const logTarget = { examId, baseUrl: exam.externalBoardBaseUrl, eventId: exam.externalBoardEventId };
  try {
    const appKey = exam.externalBoardApiKey?.trim() || externalBoardFallbackKey(exam.externalBoardBaseUrl, await getExternalLoginSettings());
    if (!appKey) throw new PushError('请填写推送密钥或在系统设置中配置 CWNUPAA 外部登录密钥，并在官网授予外榜权限');
    const definition = await prisma.exam.findUnique({ where: { id: examId }, select: {
      problems: { orderBy: { order: 'asc' }, select: { id: true, order: true, label: true, title: true, score: true, hydroScore: true, timeLimitMs: true, memoryLimitMb: true, balloonColor: true } },
      candidates: { select: { id: true, examNumber: true }, orderBy: { id: 'asc' } },
    } });
    if (!definition || controller.signal.aborted) throw new PushStopped();
    const configHash = hash(['incremental-submission-scan-v2', exam.externalBoardBaseUrl, appKey, exam.externalBoardEventId, exam.startAt, exam.endAt,
      exam.platform, exam.platformBaseUrl, exam.platformContestId, exam.novaJudgeApiKey, exam.novaJudgeTimezone, exam.hydroBrowserApiKey,
      definition.problems.map(p => exam.platform === 'HYDRO' ? [p.id, p.order, p.label, p.score, p.hydroScore] : [p.id, p.order, p.score, p.hydroScore]), definition.candidates,
      ...(exam.platform === 'HYDRO' ? [exam.contestRule] : [])]);
    let state = await prisma.externalBoardSync.findUniqueOrThrow({ where: { examId } });
    if (state.leaseToken !== token) throw new PushStopped();
    const reset = state.configHash !== configHash;
    if (reset || !state.scanUntil) {
      const updated = await prisma.externalBoardSync.updateMany({ where: ownsLease, data: {
        configHash, ...(reset ? { problemsHash: null, syncedThrough: null } : {}),
        scanUntil: now, cursorAt: null, cursorId: null,
      } });
      if (!updated.count) throw new PushStopped();
      state = { ...state, configHash, scanUntil: now, cursorAt: null, cursorId: null,
        ...(reset ? { problemsHash: null, syncedThrough: null } : {}) };
    }

    async function ensureActive() {
      if (controller.signal.aborted) throw new PushStopped();
      // Recheck the saved switch before EVERY request, including the second
      // request in a tick. No HTTP request runs inside a database transaction.
      const now = new Date();
      const active = {
        ...ownsLease, leaseUntil: { gt: now },
        exam: { externalBoardEnabled: true, externalBoardBaseUrl: exam!.externalBoardBaseUrl, externalBoardEventId: exam!.externalBoardEventId, externalBoardApiKey: exam!.externalBoardApiKey, externalBoardIntervalSeconds: exam!.externalBoardIntervalSeconds,
          startAt: exam!.startAt, endAt: exam!.endAt,
          platform: exam!.platform, platformBaseUrl: exam!.platformBaseUrl, platformContestId: exam!.platformContestId, novaJudgeApiKey: exam!.novaJudgeApiKey, novaJudgeTimezone: exam!.novaJudgeTimezone, hydroBrowserApiKey: exam!.hydroBrowserApiKey,
          ...(exam!.platform === 'HYDRO' ? { contestRule: exam!.contestRule } : {}) },
      };
      if (leaseUntil - +now > RENEW_WITHIN_MS) {
        const existing = await prisma.externalBoardSync.findFirst({ where: active, select: { examId: true } });
        if (!existing || controller.signal.aborted) throw new PushStopped();
        return;
      }
      let renewedUntil = new Date();
      const renewed = await externalBoardTransaction(examId, tx => {
        renewedUntil = new Date(Date.now() + LEASE_MS);
        return tx.externalBoardSync.updateMany({ where: {
          ...active, leaseUntil: { gt: new Date() },
        }, data: { leaseUntil: renewedUntil } });
      });
      if (!renewed.count || controller.signal.aborted) throw new PushStopped();
      leaseUntil = +renewedUntil;
    }

    async function post(kind: 'problems' | 'submissions', count: number, serializedItems: string) {
      await ensureActive();
      // Items were already validated and encoded for the manifest hash or byte budget.
      const body = `{"api_key":${JSON.stringify(appKey)},"${kind}":${serializedItems}}`;
      let response: Response;
      try {
        response = await fetch(externalBoardEndpoint(exam!.externalBoardBaseUrl!, exam!.externalBoardEventId!, kind), {
          method: 'POST', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(RECEIVER_TIMEOUT_MS)]),
          headers: { 'content-type': 'application/json' },
          body,
        });
      } catch {
        if (controller.signal.aborted) throw new PushStopped();
        throw new PushError('连接 CWNUPAA 官网失败或超时，后台将自动重试');
      }
      const result = await response.json().catch(() => null);
      // Never persist arbitrary remote messages: they may echo a submitted key.
      if (response.status === 403 || Number(result?.code) === 403) throw new PushError('CWNUPAA 密钥未被授予外榜权限，请在官网接口管理中检查');
      if (!response.ok || Number(result?.code) !== 200) throw new PushError('CWNUPAA 拒绝接收，请检查 API 地址、密钥启用状态及赛事 ID');
      if (kind === 'submissions') {
        const received = typeof result?.data === 'string' ? result.data.match(/^成功处理并保存了 (\d+) 条提交记录$/)?.[1] : undefined;
        if (received === undefined || Number(received) !== count) {
          throw new PushError('官网未完整接收提交记录，请检查赛事 ID、报名审核状态及比赛账号是否与考号一致');
        }
      }
      if (kind === 'problems') problemCount += count;
      else submissionCount += count;
    }

    async function checkpoints(ids: string[]) {
      const rows = ids.length ? await prisma.novaJudgeBoardRecord.findMany({ where: { examId, remoteId: { in: ids } },
        select: { remoteId: true, payloadHash: true } }) : [];
      return new Map(rows.map(row => [row.remoteId, row.payloadHash]));
    }

    async function saveBatch(data: Prisma.ExternalBoardSyncUpdateManyMutationInput, sent: Checkpoint[]) {
      await externalBoardTransaction(examId, async tx => {
        const saved = await tx.externalBoardSync.updateMany({ where: { ...ownsLease, leaseUntil: { gt: new Date() } }, data });
        if (!saved.count) throw new PushStopped();
        if (sent.length) await tx.$executeRaw`
          INSERT INTO NovaJudgeBoardRecord (examId, remoteId, payloadHash)
          VALUES ${Prisma.join(sent.map(({ remoteId, payloadHash }) => Prisma.sql`(${examId}, ${remoteId}, ${payloadHash})`))}
          ON DUPLICATE KEY UPDATE payloadHash = VALUES(payloadHash)`;
      });
    }

    await ensureActive();
    const usernames = new Set(definition.candidates.map(candidate => candidate.examNumber));
    const scanUntil = state.scanUntil!;
    const scanSince = externalBoardScanSince(exam.startAt, state.syncedThrough, scanUntil);
    const incremental = +scanSince > +exam.startAt;
    const nova = exam.platform === 'NOVAJUDGE' ? await readNovaScan(exam, controller.signal, usernames, scanUntil, configHash) : null;
    const hydro = exam.platform === 'HYDRO_BROWSER' ? await readHydroBoardPage(exam, await getHydroSettings(),
      { after: state.cursorId, since: scanSince, until: scanUntil }, usernames, controller.signal) : null;
    const remote = hydro || nova;
    const problems = remote ? remote.problems : definition.problems.map(problem => externalBoardProblem(problem, exam.contestRule === 'XCPC'));
    const manifest = serializeExternalBoardPayload(problems);
    const problemsHash = hash(manifest);
    if (state.problemsHash !== problemsHash && problems.length) {
      await post('problems', problems.length, manifest);
      await prisma.externalBoardSync.updateMany({ where: ownsLease, data: { problemsHash } });
    }
    if (remote) {
      const cursor = state.cursorId;
      const offset = nova && cursor ? nextNovaRecord(nova.records, cursor) : 0;
      const candidates = remote.records.slice(offset, offset + SCAN_PAGE_SIZE).map(record => ({ record, remoteId: hash([exam.platform, record.remoteId]) }));
      const published = await checkpoints(candidates.map(({ remoteId }) => remoteId));
      const payloads: string[] = [];
      const sent: Checkpoint[] = [];
      let consumed = 0;
      let bytes = 0;
      for (const { record, remoteId } of candidates) {
        const json = serializeExternalBoardPayload(record.payload);
        const payloadHash = hash([configHash, json]);
        if (published.get(remoteId) !== payloadHash) {
          const size = Buffer.byteLength(json);
          if (payloads.length >= BATCH_SIZE || (payloads.length && bytes + size > MAX_BATCH_BYTES)) break;
          payloads.push(json);
          sent.push({ remoteId, payloadHash });
          bytes += size;
        }
        consumed++;
      }
      if (payloads.length) await post('submissions', payloads.length, `[${payloads.join(',')}]`);
      const last = candidates[consumed - 1]?.record.remoteId;
      let nextCursor = hydro?.nextAfter ?? null;
      if (last && offset + consumed < remote.records.length) nextCursor = hydro ? last.slice('hydro:'.length) : last;
      const complete = nextCursor === null;
      await ensureActive();
      await saveBatch({
        scanUntil: complete ? null : state.scanUntil, syncedThrough: complete ? state.scanUntil : state.syncedThrough,
        cursorId: nextCursor, cursorAt: null,
        lastSuccessAt: new Date(), lastError: null, nextAttemptAt: new Date(Date.now() + (complete ? intervalMs : SCHEDULER_MS)), leaseToken: null, leaseUntil: null,
      }, sent);
      if (complete && nova) worker.externalBoardNovaScans?.delete(examId);
      const source = hydro ? 'HydroOJ' : 'NovaJudge';
      appendExternalBoardLog({ ...logTarget, status: 'SUCCESS', problemCount, submissionCount, durationMs: Date.now() - startedAt,
        message: complete ? `${source} 外榜同步完成` : `${source} 本批同步完成，剩余记录将在下一次继续推送` });
      return;
    }
    const scanEnd = new Date(Math.min(+exam.endAt, +scanUntil));
    const eligible = {
      examId, createdAt: { gte: exam.startAt, lt: scanEnd },
      ...(exam.contestRule === 'LANQIAO' ? {} : { AND: [{ OR: [{ judgeAt: { not: null } }, { status: 30 }, { manualScore: { not: null } }] }] }),
    };
    const lowerBound = state.cursorAt && +state.cursorAt > +scanSince ? state.cursorAt : scanSince;
    const subsequent = (time: Prisma.Sql) => state.cursorAt && state.cursorId
      ? Prisma.sql`AND (${time} > ${state.cursorAt} OR (${time} = ${state.cursorAt} AND s.id > ${state.cursorId}))` : Prisma.empty;
    const judged = exam.contestRule === 'LANQIAO' ? Prisma.empty
      : Prisma.sql`AND (s.judgeAt IS NOT NULL OR s.status = 30 OR s.manualScore IS NOT NULL)`;
    const columns = Prisma.sql`s.id, s.createdAt, s.updatedAt, s.candidateId, s.problemId, s.status, s.statusText,
      s.judgeAt, s.score, s.manualScore, s.lang, s.time, s.memory`;
    const contestWindow = Prisma.sql`s.examId = ${examId} AND s.createdAt >= ${exam.startAt} AND s.createdAt < ${scanEnd}`;
    const pageSize = SCAN_PAGE_SIZE + 1;
    const updated = Prisma.sql`s.updatedAt`, created = Prisma.sql`s.createdAt`;
    // Each disjoint branch uses the later timestamp and yields at most one page.
    // Rejudging an old submission advances its update time without changing its RID.
    const references = incremental ? await prisma.$queryRaw<BoardReference[]>`
      SELECT ${columns}
      FROM (
        (SELECT ${columns}, s.updatedAt AS changedAt FROM ContestSubmission AS s
         WHERE ${contestWindow} AND s.updatedAt >= ${lowerBound} AND s.updatedAt <= ${scanUntil}
           AND s.updatedAt >= s.createdAt ${subsequent(updated)} ${judged}
         ORDER BY s.updatedAt ASC, s.id ASC LIMIT ${pageSize})
        UNION ALL
        (SELECT ${columns}, s.createdAt AS changedAt FROM ContestSubmission AS s
         WHERE ${contestWindow} AND s.createdAt >= ${lowerBound} AND s.createdAt > s.updatedAt
           ${subsequent(created)} ${judged}
         ORDER BY s.createdAt ASC, s.id ASC LIMIT ${pageSize})
      ) AS s
      ORDER BY s.changedAt ASC, s.id ASC LIMIT ${pageSize}` : await prisma.contestSubmission.findMany({ where: {
      ...eligible,
      ...(state.cursorAt ? { OR: [
        { createdAt: { gt: state.cursorAt } },
        { createdAt: state.cursorAt, ...(state.cursorId ? { id: { gt: state.cursorId } } : {}) },
      ] } : {}),
    }, select: referenceFields,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: pageSize });
    // Bound allocation before reading code bodies. Keep problem/account metadata
    // from the same definition used for this batch's published manifest.
    const byProblem = new Map(definition.problems.map(problem => [problem.id, problem]));
    const byCandidate = new Map(definition.candidates.map(candidate => [candidate.id, candidate]));
    const payloads: string[] = [];
    const sent: Checkpoint[] = [];
    const batch = references.slice(0, SCAN_PAGE_SIZE);
    const published = await checkpoints(batch.map(row => `proctor:${row.id}`));
    const prepared = batch.map(ref => {
      const problem = byProblem.get(ref.problemId), candidate = byCandidate.get(ref.candidateId);
      if (!problem || !candidate) return { ref, payload: null, payloadHash: null };
      const payload = externalBoardSubmission({ ...ref, code: '' }, problem, candidate, exam.contestRule);
      const payloadHash = hash([configHash, ref.updatedAt, serializeExternalBoardPayload(payload)]);
      return { ref, payload, payloadHash: published.get(payload.rid) === payloadHash ? null : payloadHash };
    });
    let codeGroup = new Map<string, string | null | undefined>();
    let bytes = 0, consumed = 0, last: (typeof references)[number] | undefined;
    const readUntil = Date.now() + 10_000;
    for (const [index, { ref, payload, payloadHash }] of prepared.entries()) {
      if (controller.signal.aborted || Date.now() >= leaseUntil) throw new PushStopped();
      if (Date.now() >= readUntil) break;
      if (!payload) throw new PushStopped(); // Reload the definition before assigning identities.
      if (payloadHash) {
        if (payloads.length >= BATCH_SIZE) break;
        if (!codeGroup.has(ref.id)) {
          const group = prepared.slice(index).filter(item => item.payloadHash !== null)
            .slice(0, Math.min(CODE_READ_WIDTH, BATCH_SIZE - payloads.length));
          const matchingRevision = Prisma.join(group.map(({ ref: row }) => Prisma.sql`(id = ${row.id} AND updatedAt = ${row.updatedAt})`), ' OR ');
          const judgement = exam.contestRule === 'LANQIAO' ? Prisma.empty : Prisma.sql`AND (judgeAt IS NOT NULL OR status = 30 OR manualScore IS NOT NULL)`;
          const rows = await prisma.$queryRaw<{ id: string; code: string | null }[]>`
            SELECT id, CASE WHEN OCTET_LENGTH(code) <= ${MAX_BATCH_BYTES} THEN code ELSE NULL END AS code
            FROM ContestSubmission
            WHERE examId = ${examId} AND createdAt >= ${exam.startAt} AND createdAt < ${scanEnd}
              ${judgement} AND (${matchingRevision})`;
          codeGroup = new Map(group.map(({ ref: row }) => [row.id, undefined]));
          for (const row of rows) codeGroup.set(row.id, row.code);
        }
        let code = codeGroup.get(ref.id);
        // A single oversized historical source is still sent in its own batch.
        if (code === null) {
          if (payloads.length) break;
          const row = await prisma.contestSubmission.findFirst({ where: { ...eligible, id: ref.id, updatedAt: ref.updatedAt }, select: { code: true } });
          code = row?.code;
        }
        // Updates that moved beyond this cutoff are revisited by the next scan.
        if (code !== undefined) {
          const json = serializeExternalBoardPayload({ ...payload, code });
          const size = Buffer.byteLength(json);
          if (payloads.length && bytes + size > MAX_BATCH_BYTES) break;
          payloads.push(json);
          sent.push({ remoteId: payload.rid, payloadHash });
          bytes += size;
        }
      }
      consumed++; last = ref;
    }
    if (controller.signal.aborted || Date.now() >= leaseUntil) throw new PushStopped();
    if (payloads.length) await post('submissions', payloads.length, `[${payloads.join(',')}]`);
    const complete = consumed === references.length;
    await saveBatch({
      ...(last ? { cursorAt: incremental && last.updatedAt > last.createdAt ? last.updatedAt : last.createdAt, cursorId: last.id } : {}),
      ...(complete ? { syncedThrough: state.scanUntil, scanUntil: null, cursorAt: null, cursorId: null } : {}),
      lastSuccessAt: new Date(), lastError: null,
      nextAttemptAt: new Date(Date.now() + (complete ? intervalMs : SCHEDULER_MS)), leaseToken: null, leaseUntil: null,
    }, sent);
    appendExternalBoardLog({
      ...logTarget, status: 'SUCCESS', problemCount, submissionCount, durationMs: Date.now() - startedAt,
      message: problemCount || submissionCount ? `推送成功${complete ? '' : '，剩余记录将在下一次继续推送'}`
        : complete ? '同步检查完成，没有新增或更新的提交记录' : '本批检查完成，剩余记录将在下一次继续同步',
    });
  } catch (error) {
    const stopped = error instanceof PushStopped || controller.signal.aborted;
    const message = error instanceof PushError || error instanceof ExternalBoardCredentialError || error instanceof ExternalBoardPayloadError || error instanceof HydroBoardError ? error.message : exam.platform === 'NOVAJUDGE' && error instanceof Error
      && /^NovaJudge|^读取 NovaJudge|^请填写 NovaJudge/.test(error.message) ? error.message : '外榜推送失败，后台将自动重试';
    const saved = await externalBoardTransaction(examId, tx => tx.externalBoardSync.updateMany({ where: ownsLease, data: {
      leaseToken: null, leaseUntil: null,
      nextAttemptAt: new Date(Date.now() + (stopped ? SCHEDULER_MS : retryMs)),
      ...(!stopped && { lastError: message }),
    } }));
    if (saved.count) appendExternalBoardLog({
      ...logTarget, status: stopped ? 'INFO' : 'ERROR', problemCount, submissionCount, durationMs: Date.now() - startedAt,
      message: stopped ? '本次推送已停止' : `${message}；${retryMs / 1000} 秒后自动重试`,
    });
  } finally {
    if (worker.externalBoardControllers.get(examId) === controller) worker.externalBoardControllers.delete(examId);
  }
}

async function dispatchExternalBoards(active: Map<string, Promise<void>>, capacity: number) {
  const now = new Date();
  const activeIds = [...active.keys()];
  const inProgress = activeIds.length ? Prisma.sql`AND e.id NOT IN (${Prisma.join(activeIds)})` : Prisma.empty;
  const enabled = Prisma.sql`e.externalBoardEnabled = TRUE AND e.externalBoardBaseUrl IS NOT NULL AND e.externalBoardEventId IS NOT NULL`;
  // Each branch can walk its own index and return at most the open worker slots.
  // An empty result means no configured boards. A NULL id means a board is
  // configured but not due yet, so keep checking its deadline every second.
  const exams = await prisma.$queryRaw<{ id: string | null }[]>`
    SELECT due.id FROM (SELECT 1 FROM Exam AS e WHERE ${enabled} LIMIT 1) AS configured
    LEFT JOIN (
      (SELECT e.id, NULL AS nextAttemptAt
       FROM Exam AS e
       WHERE ${enabled} ${inProgress}
         AND NOT EXISTS (SELECT 1 FROM ExternalBoardSync AS s WHERE s.examId = e.id)
       ORDER BY e.id ASC LIMIT ${capacity})
      UNION ALL
      (SELECT s.examId AS id, s.nextAttemptAt
       FROM ExternalBoardSync AS s JOIN Exam AS e ON e.id = s.examId
       WHERE (s.nextAttemptAt IS NULL OR s.nextAttemptAt <= ${now})
         AND (s.leaseUntil IS NULL OR s.leaseUntil < ${now})
         AND ${enabled} ${inProgress}
       ORDER BY s.nextAttemptAt ASC, s.examId ASC LIMIT ${capacity})
    ) AS due ON TRUE
    ORDER BY due.nextAttemptAt ASC, due.id ASC LIMIT ${capacity}`;
  worker.externalBoardIdleUntil = exams.length ? 0 : +now + UNCONFIGURED_POLL_MS;
  const jobs: Promise<void>[] = [];
  for (const { id } of exams) {
    if (id === null) continue;
    const batch = pushExternalBoard(id).catch(() => console.error('External board batch failed; will retry'))
      .finally(() => { if (active.get(id) === batch) active.delete(id); });
    active.set(id, batch);
    jobs.push(batch);
  }
  return jobs;
}

export function triggerExternalBoardPush() {
  const active: Map<string, Promise<void>> = worker.externalBoardActive ??= new Map();
  const capacity = MAX_ACTIVE_BOARDS - active.size;
  if (worker.externalBoardDispatch || capacity <= 0) return worker.externalBoardTask ?? Promise.resolve();
  const ongoing = [...active.values()];
  const dispatch = dispatchExternalBoards(active, capacity)
    .finally(() => { if (worker.externalBoardDispatch === dispatch) delete worker.externalBoardDispatch; });
  worker.externalBoardDispatch = dispatch;
  // Every second replenish the idle slots, even if an unrelated exam is still running.
  const task = dispatch.catch(() => {
    console.error('External board worker failed; will retry');
    return [];
  }).then(async jobs => { await Promise.all([...ongoing, ...jobs]); })
    .finally(() => { if (worker.externalBoardTask === task) delete worker.externalBoardTask; });
  worker.externalBoardTask = task;
  return task;
}

export function requestExternalBoardPush(examId: string) {
  // A setting change may revoke an active batch. Start again once it has released its resources.
  const busy = worker.externalBoardActive?.get(examId) ?? worker.externalBoardDispatch;
  if (busy) void busy.then(() => triggerExternalBoardPush(), () => triggerExternalBoardPush());
  else void triggerExternalBoardPush();
}

export function startExternalBoardWorker() {
  if (worker.externalBoardTimer) return;
  worker.externalBoardTimer = setInterval(() => {
    if (Date.now() >= (worker.externalBoardIdleUntil ?? 0)) void triggerExternalBoardPush();
  }, SCHEDULER_MS);
  worker.externalBoardTimer.unref();
}
