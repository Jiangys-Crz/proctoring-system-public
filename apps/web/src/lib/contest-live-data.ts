import { createHash } from 'node:crypto';
import type { Exam, Prisma } from '@prisma/client';
import type { ContestDisplayChartScene } from './contest-display-contract';
import { prisma } from './db';
import { AuthError } from './auth';
import { getHydroSettings } from './settings';
import { HydroBoardError, readHydroBoardPage, type HydroBoardRunMetadata } from './hydro-board';
import { readNovaJudgeBoard } from './novajudge-board';
import { ContestEventFeedError, configuredContestEventFeed, readContestEventFeed } from './contest-live-event-feed';
import { hydroStatusText } from './hydro-status';
import { IGNORED_SUBMISSION_STATUS, problemLabel } from './contest-rules';
import { isContestLiveSupported, type ContestLiveFreeze, type ContestLiveScoreboardVersion, type ContestLiveTeam } from './contest-live-contract';
import { contestLivePresentation, liveRoster, type LiveRun, type LiveSnapshot, type LiveSource } from './contest-live-scoring';
import { readContestLiveSettings } from './contest-live-settings';
import { coalesceContestRead } from './contest-read-coalescing';

const sourceOf = (platform: Exam['platform']): LiveSource =>
  platform === 'HYDRO_BROWSER' ? 'hydro' : platform === 'NOVAJUDGE' ? 'nova' : 'local';

const statuses = new Map([
  ['Accepted', 1], ['Wrong Answer', 2], ['Time Limit Exceeded', 3], ['Memory Limit Exceeded', 4],
  ['Output Limit Exceeded', 5], ['Runtime Error', 6], ['Compile Error', 7], ['System Error', 8],
  ['Presentation Error', 31], ['Queueing', 20], ['Judging', 21], ['Compiling', 22], ['Waiting', 0],
  ['Cancelled', 30], ['Canceled', 30], ['AC', 1], ['WA', 2], ['TLE', 3], ['MLE', 4], ['OLE', 5], ['RE', 6], ['CE', 7],
  ['PE', 31],
]);

function statusAndVerdict(raw: string, status?: number) {
  const verdict = statuses.has(raw) ? raw : hydroStatusText(raw, status);
  return { verdict, status: status ?? statuses.get(verdict) ?? 2 };
}

type LocalState = { snapshot: LiveSnapshot; byId: Map<string, LiveRun | null>; problemsKey: string; lastFullAt: number };
const localRunFields = { id: true, candidateId: true, problemId: true, status: true, statusText: true, score: true, manualScore: true,
  createdAt: true, lang: true, judgeAt: true } as const;
type LocalRunRow = Prisma.ContestSubmissionGetPayload<{ select: typeof localRunFields }>;
const LOCAL_FULL_REFRESH_MS = 30_000;
const LOCAL_UPDATE_OVERLAP_MS = 5_000;

function sameLocalRun(a: LiveRun | null | undefined, b: LiveRun) {
  return a != null && a.candidateId === b.candidateId && a.problemId === b.problemId && a.status === b.status && a.score === b.score
    && a.manualScore === b.manualScore && +a.createdAt === +b.createdAt && a.verdict === b.verdict && a.language === b.language
    && a.judgedAt?.getTime() === b.judgedAt?.getTime();
}

async function localSnapshot(exam: Exam, capturedAt: Date, previous?: LocalState): Promise<LocalState> {
  if (capturedAt < exam.startAt) {
    if (previous && previous.snapshot.capturedAt < exam.startAt) {
      return { ...previous, snapshot: { ...previous.snapshot, capturedAt } };
    }
    return { snapshot: { problems: [], runs: [], capturedAt }, byId: new Map(), problemsKey: '[]', lastFullAt: +capturedAt };
  }
  const withinExam = { examId: exam.id, createdAt: { gte: exam.startAt, lt: exam.endAt, lte: capturedAt } };
  const { problems, rows, full } = await prisma.$transaction(async tx => {
    const problems = await tx.examProblem.findMany({ where: { examId: exam.id, sourceDeleted: false }, orderBy: { order: 'asc' },
      select: { id: true, order: true, label: true, title: true, score: true, hydroScore: true, problemType: true, balloonColor: true } });
    if (previous && previous.snapshot.capturedAt >= exam.startAt && capturedAt >= previous.snapshot.capturedAt
      && +capturedAt - previous.lastFullAt < LOCAL_FULL_REFRESH_MS) {
      const watermark = previous.snapshot.capturedAt;
      const [rows, count] = await Promise.all([
        tx.$queryRaw<LocalRunRow[]>`
          SELECT s.id, s.candidateId, s.problemId, s.status, s.statusText, s.score, s.manualScore, s.createdAt, s.lang, s.judgeAt
          FROM (
            SELECT id FROM ContestSubmission WHERE examId = ${exam.id} AND updatedAt >= ${new Date(+watermark - LOCAL_UPDATE_OVERLAP_MS)}
            UNION DISTINCT
            SELECT id FROM ContestSubmission WHERE examId = ${exam.id} AND createdAt > ${watermark}
              AND createdAt >= ${exam.startAt} AND createdAt < ${exam.endAt} AND createdAt <= ${capturedAt}
          ) AS changed JOIN ContestSubmission AS s ON s.id = changed.id
          WHERE s.createdAt >= ${exam.startAt} AND s.createdAt < ${exam.endAt} AND s.createdAt <= ${capturedAt}`,
        tx.contestSubmission.count({ where: withinExam }),
      ]);
      let expectedCount = previous.byId.size;
      for (const { id } of rows) if (!previous.byId.has(id)) expectedCount++;
      // The covering time index also detects hard deletes and inserts outside the watermark.
      if (count === expectedCount) return { problems, rows, full: false };
    }
    return { problems, rows: await tx.contestSubmission.findMany({ where: withinExam, select: localRunFields }), full: true };
  }, { isolationLevel: 'RepeatableRead', maxWait: 3000, timeout: 15_000 });
  const problemsKey = JSON.stringify(problems);
  const previousById = previous?.byId;
  let updatedById = full ? new Map<string, LiveRun | null>() : null;
  let changed = !previous;
  for (const { statusText, lang, judgeAt, ...run } of rows) {
    const old = previousById?.get(run.id);
    if (run.status === IGNORED_SUBMISSION_STATUS) {
      changed ||= !!old;
      if (full || old !== null) (updatedById ??= new Map(previousById)).set(run.id, null);
      continue;
    }
    const projected = { ...run, language: lang, judgedAt: judgeAt, ...statusAndVerdict(statusText || '', run.status) };
    if (!sameLocalRun(old, projected)) {
      changed = true;
      (updatedById ??= new Map(previousById)).set(run.id, projected);
    }
    else if (full) updatedById!.set(run.id, old!);
  }
  const byId = updatedById ?? previousById!;
  const sameProblems = previous?.problemsKey === problemsKey;
  if (full && !changed && previousById) {
    for (const [id, run] of previousById) if (run && !byId.has(id)) { changed = true; break; }
  }
  const snapshot: LiveSnapshot = { capturedAt, runs: !changed && sameProblems ? previous.snapshot.runs : [...byId.values()].filter(run => run !== null),
    problems: sameProblems ? previous.snapshot.problems : problems.map(problem => ({
      id: problem.id, label: problem.label || problemLabel(problem.order), name: problem.title,
      color: exam.contestRule === 'XCPC' ? problem.balloonColor : null,
      maxScore: problem.score, hydroScore: problem.hydroScore, objective: problem.problemType === 'objective',
    })) };
  return { snapshot, byId, problemsKey, lastFullAt: full ? +capturedAt : previous!.lastFullAt };
}

async function novaSnapshot(exam: Exam, accounts: Map<string, string>, capturedAt: Date, signal: AbortSignal): Promise<LiveSnapshot> {
  const board = await readNovaJudgeBoard(exam, signal, new Set(accounts.keys()), capturedAt, true);
  return { capturedAt, rule: 'XCPC', problems: board.problems.map(problem => ({
    id: problem.display_id, label: problem.display_id, name: problem.title, maxScore: problem.score, hydroScore: 100, color: null,
  })), runs: board.records.map(({ payload: run, broadcastSubmittedAt }) => ({
    id: run.rid, candidateId: accounts.get(run.username)!, problemId: run.problem, score: run.score, language: run.language,
    createdAt: broadcastSubmittedAt!, ...statusAndVerdict(run.status),
  })) };
}

function hydroResult(row: Pick<HydroBoardRunMetadata, 'status' | 'score' | 'language' | 'judgedAt'>, acm: boolean) {
  if ([9, 30].includes(row.status) || (acm && row.status === 31)) return null;
  const status = row.status === 10 ? 8 : row.status === 11 ? 2 : row.status;
  return { score: row.score, language: row.language, judgedAt: row.judgedAt ? new Date(row.judgedAt) : null,
    ...statusAndVerdict(status === 31 ? 'Presentation Error' : '', status) };
}

async function revealHydroExport(exam: Exam, connection: Awaited<ReturnType<typeof getHydroSettings>>, accounts: Map<string, string>,
  capturedAt: Date, signal: AbortSignal, frozenAt: string, runs: LiveRun[], acm: boolean) {
  const lock = new Date(frozenAt);
  const matchingRuns = new Map(runs.filter(run => run.createdAt > lock).map(run => [run.id, run]));
  if (!matchingRuns.size) return runs;
  const source = { ...exam, startAt: +lock > +exam.startAt ? lock : exam.startAt };
  const usernames = new Set(accounts.keys());
  const results = new Map<string, ReturnType<typeof hydroResult>>();
  let after: string | null = null;
  do {
    const page = await readHydroBoardPage(source, connection, { after, until: capturedAt }, usernames, signal, 'export-metadata');
    for (const row of page.submissionMetadata ?? []) {
      const original = matchingRuns.get(`hydro:${row.id}`);
      if (original && original.candidateId === accounts.get(row.username) && original.problemId === row.problemId
        && +original.createdAt === Date.parse(row.createdAt)) results.set(original.id, hydroResult(row, acm));
    }
    after = page.nextAfter;
  } while (after !== null && results.size < matchingRuns.size);
  if (results.size !== matchingRuns.size) return null;
  return runs.flatMap(run => {
    const result = results.get(run.id);
    return result === null ? [] : [result ? { ...run, ...result } : run];
  });
}

async function hydroSnapshot(exam: Exam, connection: Awaited<ReturnType<typeof getHydroSettings>>, accounts: Map<string, string>,
  capturedAt: Date, signal: AbortSignal, revealed: boolean): Promise<LiveSnapshot> {
  const usernames = new Set(accounts.keys());
  const runs: LiveRun[] = [];
  let cursor = { after: null as string | null, until: capturedAt };
  let firstPage: NonNullable<Awaited<ReturnType<typeof readHydroBoardPage>>['broadcastPage']> | undefined;
  let boardDefinition: string | undefined;
  do {
    const { broadcastPage: page, nextAfter } = await readHydroBoardPage(exam, connection, cursor, usernames, signal,
      revealed ? 'revealed-broadcast' : 'broadcast');
    if (!page?.broadcast) throw new HydroBoardError('请更新 HydroOJ 比赛数据插件 cwnupaa-proctor-contest-data 以读取直播封榜状态');
    const definition = JSON.stringify([page.rule, page.broadcast, page.problems]);
    if (boardDefinition !== undefined && definition !== boardDefinition) throw new HydroBoardError('HydroOJ 比赛设置刚刚变更，正在重新读取');
    if (!firstPage) { firstPage = page; boardDefinition = definition; }
    for (const run of page.records) {
      const candidateId = accounts.get(run.username);
      const createdAt = new Date(run.createdAt);
      if (!candidateId || createdAt > capturedAt) continue;
      const result = hydroResult(run, page.rule === 'acm');
      if (result) runs.push({ id: `hydro:${run.id}`, candidateId, problemId: run.problemId, createdAt, ...result });
    }
    cursor = { ...cursor, after: nextAfter };
  } while (cursor.after !== null);
  const page = firstPage!;
  const nativeFrozenAt = page.broadcast!.frozenAt;
  // Older plugins still support the API-key-protected export. Join its verdicts
  // only onto records already admitted by the broadcast's roster filter.
  const revealedRuns = revealed && nativeFrozenAt
    ? await revealHydroExport(exam, connection, accounts, capturedAt, signal, nativeFrozenAt, runs, page.rule === 'acm').catch(() => null)
    : null;
  const rule = page.rule === 'acm' ? 'XCPC' : page.rule === 'oi' ? 'OI' : 'IOI';
  return { capturedAt, rule, remoteFrozenAt: revealedRuns ? null : nativeFrozenAt, runs: revealedRuns ?? runs, problems: page.problems.map(problem => ({
    id: problem.id, label: problem.label, name: problem.title, color: problem.color ?? null,
    maxScore: problem.score, hydroScore: problem.hydroScore,
  })) };
}

type ReadResult = { eventFeed?: boolean; snapshot: LiveSnapshot | null; sourceError: string | null };
type CacheEntry = ReadResult & { hydroState?: Awaited<ReturnType<typeof readContestEventFeed>>['hydroState']; localState?: LocalState;
  key: string; expiresAt: number; lastReadAt: number; pending?: Promise<ReadResult> };
const broadcastCandidates = { orderBy: { id: 'asc' }, select: {
  id: true, examNumber: true, hydroAccount: true, name: true, teamName: true, groupName: true, school: true,
  college: true, ranked: true, gender: true, teamMembers: true, memberOrder: true, isTeamLeader: true,
} } as const;
const broadcastRosterFields = { candidates: broadcastCandidates, contestLiveSettings: { select: { settings: true } } } as const;
const revisionFields = { updatedAt: true, reactionLogoMatchBy: true, ...broadcastRosterFields } as const;
type BroadcastRoster = Prisma.ExamGetPayload<{ select: typeof revisionFields }>;
type RosterRead = Awaited<ReturnType<typeof readBroadcastRoster>>;
type Presentation = ReturnType<typeof contestLivePresentation>;
type Projection = { data: Presentation; expiresAt: number };
const runtime = globalThis as typeof globalThis & { contestLiveReadState?: {
  cache: Map<string, CacheEntry>;
  rosterReads: Map<string, Promise<RosterRead>>;
  revisionReads: Map<string, Promise<string | null>>;
  projections: WeakMap<LiveRun[], Map<string, Projection>>;
} };
const { cache, rosterReads, revisionReads, projections } = runtime.contestLiveReadState ??= {
  cache: new Map(), rosterReads: new Map(), revisionReads: new Map(), projections: new WeakMap(),
};

function sourceRevision(exam: BroadcastRoster, teamNameTemplate: string) {
  return createHash('sha256').update(JSON.stringify([exam.updatedAt, exam.candidates, exam.reactionLogoMatchBy, teamNameTemplate])).digest('hex');
}

export async function contestLiveSourceUnchanged(examId: string, revision: string) {
  const current = await coalesceContestRead(revisionReads, examId, async () => {
    const exam = await prisma.exam.findUnique({ where: { id: examId }, select: revisionFields });
    return exam && sourceRevision(exam, readContestLiveSettings(exam.contestLiveSettings?.settings).teamNameTemplate);
  });
  return current === revision;
}

async function readSnapshot(exam: Exam, source: LiveSource, accounts: Map<string, string>, revision: string, freeze?: ContestLiveFreeze): Promise<ReadResult> {
  let connection: Awaited<ReturnType<typeof configuredContestEventFeed>> = null;
  try { connection = source === 'local' ? null : await configuredContestEventFeed(exam, source); }
  catch (error) {
    if (error instanceof ContestEventFeedError || error instanceof AuthError) return { snapshot: null, sourceError: error.message };
    throw error;
  }
  const time = Date.now();
  const hydro = source === 'hydro' && !connection ? await getHydroSettings() : null;
  const legacyRevealed = !!hydro && !!freeze?.revealed && !!freeze.at && Date.parse(freeze.at) <= time;
  const cacheId = legacyRevealed ? `${exam.id}:legacy-revealed` : exam.id;
  const key = createHash('sha256').update(JSON.stringify([source, exam.startAt, exam.endAt, connection, hydro,
    exam.platformBaseUrl, exam.platformContestId, ...(connection ? [] : [exam.novaJudgeApiKey, exam.novaJudgeTimezone, exam.hydroBrowserApiKey, exam.hydroBrowserEventFeedApiKey]),
    ...(source === 'local' ? [revision] : [...accounts].sort())])).digest('hex');
  const previous = cache.get(cacheId);
  if (previous?.key === key) {
    previous.lastReadAt = time;
    if (previous.pending) return previous.pending;
    if (previous.expiresAt > time) return previous;
  }
  for (const [id, item] of cache) if (!item.pending && time - item.lastReadAt > 60_000) cache.delete(id);
  const entries = [...cache.values()];
  if (entries.filter(item => item.pending).length >= 6) {
    return { snapshot: previous?.key === key ? previous.snapshot : null, sourceError: '直播数据正在排队，请稍候' };
  }
  const allowedPrevious = previous?.key === key ? previous : null;
  const entry: CacheEntry = { key, eventFeed: !!connection, expiresAt: time, lastReadAt: time, snapshot: allowedPrevious?.snapshot ?? null, sourceError: null };
  const now = new Date(time);
  let refreshMs = source === 'local' ? 2_000 : 5_000;
  if (connection && now >= exam.startAt && now < exam.endAt) {
    // Hydro resumes from its cursor. NovaJudge sends a fresh contest snapshot.
    refreshMs = source === 'hydro' ? 1_000 : 2_000;
  }
  const signal = AbortSignal.timeout(45_000);
  // Existing competitions can keep broadcasting while their administrator
  // provisions CCS. A configured feed error never switches to the old source.
  const load: Promise<Pick<CacheEntry, 'snapshot' | 'hydroState' | 'localState'>> = connection
    ? readContestEventFeed(connection, accounts, now, signal, allowedPrevious?.hydroState, allowedPrevious?.snapshot)
    : source === 'nova' ? novaSnapshot(exam, accounts, now, signal).then(snapshot => ({ snapshot }))
    : hydro ? hydroSnapshot(exam, hydro, accounts, now, signal, legacyRevealed).then(snapshot => ({ snapshot }))
    : localSnapshot(exam, now, allowedPrevious?.localState).then(localState => ({ snapshot: localState.snapshot, localState }));
  entry.hydroState = allowedPrevious?.hydroState;
  entry.localState = allowedPrevious?.localState;
  entry.pending = load.then(({ snapshot, hydroState, localState }) => {
    entry.snapshot = snapshot;
    entry.hydroState = hydroState;
    entry.localState = localState;
  }).catch(error => {
    entry.sourceError = error instanceof ContestEventFeedError || error instanceof HydroBoardError
      || (!connection && source === 'nova' && error instanceof Error && /^(NovaJudge|读取 NovaJudge|请填写 NovaJudge)/.test(error.message))
      ? error.message : '无法更新直播数据，系统将重试';
  }).then(() => {
    delete entry.pending;
    const freshUntil = Date.now() + (entry.sourceError ? 10_000 : refreshMs);
    entry.expiresAt = entry.localState && entry.localState.snapshot.capturedAt < exam.startAt
      ? Math.min(freshUntil, +exam.startAt) : freshUntil;
    const result = { snapshot: entry.snapshot, sourceError: entry.sourceError, eventFeed: entry.eventFeed };
    if (cache.get(cacheId) === entry && (entry.localState?.byId.size ?? entry.snapshot?.runs.length ?? 0) > 100_000) cache.delete(cacheId);
    return result;
  });
  if (cache.size >= 32 && !previous) {
    const oldest = [...cache].filter(([, item]) => !item.pending).sort(([, a], [, b]) => a.lastReadAt - b.lastReadAt)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  cache.set(cacheId, entry);
  return entry.pending;
}

export async function readContestLiveRoster(examId: string, db: Pick<Prisma.TransactionClient, 'exam'> = prisma) {
  const exam = await db.exam.findUnique({ where: { id: examId }, include: broadcastRosterFields });
  if (!exam || !isContestLiveSupported(exam.platform, exam.contestRule)) return null;
  const source = sourceOf(exam.platform);
  const { teamNameTemplate } = readContestLiveSettings(exam.contestLiveSettings?.settings);
  const roster = liveRoster(exam, exam.candidates, source, teamNameTemplate);
  return { exam, source, roster, teamNameTemplate };
}

async function readBroadcastRoster(examId: string) {
  const result = await readContestLiveRoster(examId);
  if (!result) return null;
  return { ...result, accounts: new Map(result.exam.candidates.map(candidate => [candidate.examNumber, candidate.id])),
    revision: sourceRevision(result.exam, result.teamNameTemplate) };
}

export function readSharedContestLiveRoster(examId: string) {
  return coalesceContestRead(rosterReads, examId, () => readBroadcastRoster(examId));
}

export async function readContestLiveData(examId: string, timeline: string[] | 'all' | ((teams: ContestLiveTeam[]) => Promise<string[]>) = [], scoreboardVersion: ContestLiveScoreboardVersion = 'normal',
  manualFreeze?: ContestLiveFreeze, chartScenes?: readonly ContestDisplayChartScene[]) {
  const result = await readSharedContestLiveRoster(examId);
  if (!result) return null;
  const { exam, source, roster, accounts, revision } = result;
  const { snapshot, sourceError, eventFeed } = await readSnapshot(exam, source, accounts, revision, manualFreeze);
  // External standings can be slower than a rotation slot. Choose the teams
  // after the source read so the returned timeline belongs to the on-air slot.
  const timelineTeamIds = typeof timeline === 'function' ? await timeline(roster.teams) : timeline;
  const now = new Date();
  const revealed = eventFeed && source === 'hydro' && manualFreeze?.revealed && manualFreeze.at && Date.parse(manualFreeze.at) <= +now;
  const visibleSnapshot = snapshot && revealed ? { ...snapshot, remoteFrozenAt: null } : snapshot;
  if (visibleSnapshot) {
    const { runs, remoteFrozenAt } = visibleSnapshot;
    const phase = [now < exam.startAt, now >= exam.endAt, ...[remoteFrozenAt, manualFreeze?.at, exam.scoreboardFrozenAt]
      .map(at => !!at && +new Date(at) <= +now)];
    const teams = timelineTeamIds === 'all' ? 'all' : [...new Set(timelineTeamIds)].slice(0, 6);
    const chartSecond = chartScenes?.length ? Math.floor((+now - +exam.startAt) / 1000) : null;
    const key = JSON.stringify([revision, remoteFrozenAt, sourceError, phase, teams, scoreboardVersion, manualFreeze, chartScenes, chartSecond]);
    const variants = projections.get(runs) ?? new Map<string, Projection>();
    const existing = variants.get(key);
    if (existing && existing.expiresAt > +now) {
      return { data: { ...existing.data, updatedAt: visibleSnapshot.capturedAt.toISOString() }, sourceRevision: revision };
    }
    const data = contestLivePresentation(exam, source, roster, visibleSnapshot, sourceError, now, teams, scoreboardVersion, manualFreeze, chartScenes);
    const maxVariants = runs.length > 25_000 ? 2 : 6;
    if (!existing && variants.size >= maxVariants) variants.delete(variants.keys().next().value!);
    variants.set(key, { data, expiresAt: chartScenes?.length ? +now + 500 : Infinity });
    projections.set(runs, variants);
    return { data, sourceRevision: revision };
  }
  return { data: contestLivePresentation(exam, source, roster, null, sourceError, now, timelineTeamIds, scoreboardVersion, manualFreeze, chartScenes),
    sourceRevision: revision };
}
