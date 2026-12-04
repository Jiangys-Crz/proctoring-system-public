import { prisma } from './db';
import { Prisma, type ClientSession, type Exam } from '@prisma/client';
import { verifyClientTokenForSession } from './client-auth';
import { contestSessionAccessError } from './client-contest';
import { PUBLIC_TEST_MARKER } from './public-test';
import { IGNORED_SUBMISSION_STATUS } from './contest-rules';
import { calculateLeaderboards } from './leaderboards';
import { admittedLeaderboardDataRead } from './heavy-read-admission';
import { RequestAdmissionError } from './request-admission';
import { digest } from './json-digest';

async function loadLeaderboardData(examId: string) {
  return prisma.$transaction(async tx => {
    // Rules, points, candidates and results must belong to the same snapshot.
    const exam = await tx.exam.findUniqueOrThrow({ where: { id: examId }, select: {
      id: true, startAt: true, latestStartAt: true, endAt: true, durationMinutes: true, contestRule: true, flexible: true,
      contestType: true, published: true, showObjectiveScore: true, scoreboardFrozenAt: true,
      problems: { select: { id: true, order: true, score: true, hydroScore: true, problemType: true }, orderBy: { order: 'asc' } },
    } });
    const candidates = await tx.candidate.findMany({ where: { examId }, select: {
      id: true, examNumber: true, name: true, teamName: true, groupName: true,
      school: true, college: true, advisor: true, ranked: true, gender: true, teamMembers: true, memberOrder: true, isTeamLeader: true,
    } });
    const submissions = await tx.contestSubmission.findMany({
      where: { examId, status: { not: IGNORED_SUBMISSION_STATUS } },
      select: { id: true, candidateId: true, problemId: true, status: true, score: true, manualScore: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return { exam, candidates, submissions, capturedAt: new Date() };
  }, { isolationLevel: 'RepeatableRead', maxWait: 3000, timeout: 15_000 });
}
type Data = Awaited<ReturnType<typeof loadLeaderboardData>>;
type Policy = Data['exam'];
type SqlBoolean = boolean | number | bigint;
type SessionRow = { requestedId: string } & Pick<ClientSession, 'approvedAt' | 'status' | 'startedAt' | 'revokedAt' | 'desktopTokenHash'>
  & Pick<Exam, 'platform' | 'platformContestId'>
  & Omit<Policy, 'problems' | 'published' | 'flexible' | 'showObjectiveScore'>
  & { problems: Policy['problems'] | null; published: SqlBoolean; flexible: SqlBoolean; showObjectiveScore: SqlBoolean; publicTest: SqlBoolean | null };

async function fetchLeaderboardSessions(ids: Set<string>) {
  // Carry the requested spelling through MySQL's ID comparison. Two callers can
  // use different case for the same stored ID and still authenticate separately.
  const keys = Prisma.join([...ids].map(id => Prisma.sql`SELECT ${id} AS requestedId`), ' UNION ALL ');
  const rows = await prisma.$queryRaw<SessionRow[]>`
    SELECT lookup.requestedId, s.approvedAt, s.status, s.revokedAt, s.desktopTokenHash, COALESCE(c.startedAt, s.startedAt) AS startedAt,
      e.id, e.platform, e.platformContestId, e.startAt, e.latestStartAt, e.endAt, e.durationMinutes,
      e.contestRule, e.flexible, e.contestType, e.published, e.showObjectiveScore, e.scoreboardFrozenAt,
      JSON_TYPE(JSON_EXTRACT(marker.value, '$.examId')) = 'STRING'
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(marker.value, '$.examId')) = BINARY e.id AS publicTest,
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', p.id, 'order', p.\`order\`, 'score', p.score,
          'hydroScore', p.hydroScore, 'problemType', p.problemType)) FROM ExamProblem p WHERE p.examId = e.id) AS problems
    FROM (${keys}) lookup
    JOIN ClientSession s ON s.id = lookup.requestedId
    JOIN Exam e ON e.id = s.examId
    JOIN Candidate c ON c.id = s.candidateId AND c.examId = e.id
    LEFT JOIN SystemSetting marker ON marker.\`key\` = ${PUBLIC_TEST_MARKER}
  `;
  return new Map(rows.map(row => [row.requestedId, row]));
}

let pending: { ids: Set<string>; rows: ReturnType<typeof fetchLeaderboardSessions> } | undefined;

/** Only collect callers before issuing the statement. A request arriving while
 * SQL is in flight must see a later revocation or change of exam policy. */
async function readLeaderboardSession(sessionId: string) {
  if (!pending || pending.ids.size >= 32) {
    const ids = new Set<string>();
    const rows = new Promise<void>(resolve => setImmediate(resolve)).then(() => {
      if (pending?.ids === ids) pending = undefined;
      return fetchLeaderboardSessions(ids);
    });
    pending = { ids, rows };
  }
  pending.ids.add(sessionId);
  return (await pending.rows).get(sessionId);
}

export async function authorizeLeaderboard(request: Request, sessionId: string) {
  const row = await readLeaderboardSession(sessionId);
  if (!row) return { ok: false as const, status: 404, message: '客户端会话不存在' };
  const { approvedAt, status, revokedAt, desktopTokenHash, startedAt, publicTest, problems, requestedId: _requestedId, ...policy } = row;
  if (!verifyClientTokenForSession(request, { desktopTokenHash, miniProgramTokenHash: null, revokedAt }, 'DESKTOP')) {
    return { ok: false as const, status: 401, message: '客户端会话令牌无效或已过期' };
  }
  const exam = { ...policy, published: Boolean(policy.published), flexible: Boolean(policy.flexible), showObjectiveScore: Boolean(policy.showObjectiveScore),
    problems: (problems || []).sort((a, b) => a.order - b.order) };
  const denied = contestSessionAccessError({ approvedAt, status, exam });
  if (denied) return { ok: false as const, status: 403, message: denied };
  return { ok: true as const, exam, startedAt, publicTest: Boolean(publicTest) };
}

export function contestLeaderboardPolicy(exam: Policy) {
  return digest({ startAt: exam.startAt, latestStartAt: exam.latestStartAt, endAt: exam.endAt,
    durationMinutes: exam.durationMinutes, contestRule: exam.contestRule, flexible: exam.flexible, contestType: exam.contestType,
    published: exam.published, showObjectiveScore: exam.showObjectiveScore, scoreboardFrozenAt: exam.scoreboardFrozenAt,
    problems: exam.problems.map(problem => ({ id: problem.id, order: problem.order, score: problem.score, hydroScore: problem.hydroScore, problemType: problem.problemType })),
  });
}
type Entry = { promise: Promise<Data>; rows: number; expiresAt: number; timer?: ReturnType<typeof setTimeout> };
const shared = globalThis as typeof globalThis & { leaderboardSnapshots?: { entries: Map<string, Entry>; rows: number } };
const state = shared.leaderboardSnapshots ??= { entries: new Map<string, Entry>(), rows: 0 };
const MAX_CACHED_ROWS = 100_000;

/** Authorization remains fresh per request. Share a short scoring snapshot,
 * with a row/cell budget so many distinct exams cannot grow a cache unboundedly. */
export function readContestLeaderboardData(examId: string, expectedPolicy: Policy) {
  const policy = contestLeaderboardPolicy(expectedPolicy), key = `${examId}:${policy}`;
  const existing = state.entries.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;
  if (existing) { state.entries.delete(key); state.rows -= existing.rows; clearTimeout(existing.timer); }
  if (state.entries.size >= 128) return Promise.reject(new RequestAdmissionError());
  const entry: Entry = { promise: undefined as unknown as Promise<Data>, rows: 0, expiresAt: Infinity };
  const remove = () => {
    if (state.entries.get(key) !== entry) return;
    state.entries.delete(key); state.rows -= entry.rows; clearTimeout(entry.timer);
  };
  entry.promise = admittedLeaderboardDataRead(() => loadLeaderboardData(examId)).then(data => {
    // A cache built with older visibility/points must not override fresh authorization.
    if (contestLeaderboardPolicy(data.exam) !== policy) { remove(); throw new RequestAdmissionError(); }
    const rows = data.candidates.length + data.submissions.length + data.candidates.length * data.exam.problems.length;
    if (rows + state.rows > MAX_CACHED_ROWS) remove();
    else {
      entry.rows = rows; state.rows += rows;
      entry.expiresAt = Date.now() + 500;
      entry.timer = setTimeout(remove, 500); entry.timer.unref?.();
    }
    return data;
  }).catch(error => { remove(); throw error; });
  state.entries.set(key, entry);
  return entry.promise;
}
const calculations = new WeakMap<Data, { live?: ReturnType<typeof calculateLeaderboards> }>();
export function calculateContestLeaderboard(data: Data, timePoint?: number) {
  const previous = calculations.get(data);
  if (timePoint === undefined && previous?.live) return previous.live;
  const now = timePoint === undefined ? data.capturedAt : new Date(Math.min(+data.capturedAt, timePoint));
  const objectiveIds = new Set(data.exam.problems.filter(p => p.problemType === 'objective').map(p => p.id));
  const visible = now >= data.exam.endAt || data.exam.showObjectiveScore ? data.submissions : data.submissions.filter(row => !objectiveIds.has(row.problemId));
  const result = calculateLeaderboards(data.exam, data.exam.problems, data.candidates, visible, now);
  if (timePoint === undefined) calculations.set(data, { live: result });
  return result;
}
