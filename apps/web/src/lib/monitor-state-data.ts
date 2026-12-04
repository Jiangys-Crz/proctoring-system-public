import { prisma } from './db';
import { PUBLIC_USER_SELECT } from './public-dto';
import { settleReads } from './request-admission';
import { candidateRoomScope } from './permissions';
import { countMonitorAlertPeople } from './monitor-alert-people';

type MonitorExam = Awaited<ReturnType<typeof readMonitorExam>>;
type MonitorData = Awaited<ReturnType<typeof readMonitorData>>;
const state = globalThis as typeof globalThis & {
  monitorExamReads?: Map<string, Promise<MonitorExam>>;
  monitorDataReads?: Map<string, Promise<MonitorData>>;
};
const examReads = state.monitorExamReads ??= new Map<string, Promise<MonitorExam>>();
const dataReads = state.monitorDataReads ??= new Map<string, Promise<MonitorData>>();
const MAX_PENDING_SCOPES = 256;

async function shareRead<T>(reads: Map<string, Promise<T>>, key: string, read: () => PromiseLike<T>) {
  const current = reads.get(key);
  if (current) return current;
  // Share only ongoing reads, never completed data or permission decisions.
  // A burst of unrelated scopes must not create an unbounded sharing map.
  if (reads.size >= MAX_PENDING_SCOPES) return read();
  const pending = Promise.resolve(read());
  reads.set(key, pending);
  try { return await pending; }
  finally { if (reads.get(key) === pending) reads.delete(key); }
}

// The monitor uses problem titles/scores. Statements, private judge config and
// attachment lists belong to the problem endpoints, not every two-second poll.
export function loadMonitorExam(examId: string) {
  return shareRead(examReads, examId, () => readMonitorExam(examId));
}

function readMonitorExam(examId: string) {
  return prisma.exam.findUnique({
    where: { id: examId },
    omit: { externalBoardApiKey: true, novaJudgeApiKey: true, hydroBrowserApiKey: true, hydroBrowserEventFeedApiKey: true },
    include: { problems: {
      orderBy: { order: 'asc' },
      select: { id: true, order: true, label: true, sourceDeleted: true, hydroProblemId: true, title: true,
        problemType: true, hydroScore: true, scorePercent: true, score: true },
    } },
  });
}

// Keep room predicates on every query: these are fresh reads, never a cached
// authorization snapshot. Printing still loads the full body via /document.
export function loadMonitorData(examId: string, userId: string, manageable: boolean, alertSummary = false) {
  // Every manager is authorized for the whole exam before reaching this read.
  // Proctor room assignments can be partially revoked while an older request
  // is pending, so even the same proctor must get a new scoped database read.
  if (!manageable) return readMonitorData(examId, userId, false, alertSummary);
  return shareRead(dataReads, JSON.stringify([examId, alertSummary]), () => readMonitorData(examId, userId, true, alertSummary));
}

async function readMonitorData(examId: string, userId: string, manageable: boolean, alertSummary: boolean) {
  const candidateScope = manageable ? { examId } : candidateRoomScope(examId, userId);

  const [candidates, loginRequests, sessions, alerts, mediaSegments, rooms, cheatingRecords, printJobs, pendingAlertPeople] = await settleReads([
    prisma.candidate.findMany({ where: candidateScope, orderBy: [{ seatNo: 'asc' }, { examNumber: 'asc' }], omit: { password: true } }),
    prisma.loginRequest.findMany({
      where: { examId, status: 'REQUESTING', candidate: candidateScope },
      orderBy: { createdAt: 'asc' }
    }),
    prisma.clientSession.findMany({ where: { examId, candidate: candidateScope }, orderBy: { updatedAt: 'desc' }, omit: { desktopTokenHash: true, miniProgramTokenHash: true, monitoringAlertState: true } }),
    alertSummary ? Promise.resolve([]) : prisma.alert.findMany({
      where: { examId, candidate: candidateScope },
      // MySQL sorts NULL first, so old unresolved incidents remain actionable.
      orderBy: [{ acknowledgedAt: 'asc' }, { createdAt: 'desc' }],
      take: 80
    }),
    prisma.mediaSegment.findMany({
      where: {
        examId,
        candidate: candidateScope,
        deletedAt: null, channel: { in: ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'] }
      },
      orderBy: { startedAt: 'desc' },
      take: 300
    }),
    prisma.examRoom.findMany({
      where: { examId, ...(manageable ? {} : { proctors: { some: { userId } } }) },
      include: {
        proctors: { include: { user: { select: PUBLIC_USER_SELECT } } },
        candidates: { where: { candidate: { examId } } }
      },
      orderBy: { createdAt: 'asc' }
    }),
    prisma.cheatingRecord.findMany({
      where: { examId, candidate: candidateScope },
      include: {
        markedBy: { select: PUBLIC_USER_SELECT },
        canceledBy: { select: PUBLIC_USER_SELECT }
      },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.printJob.findMany({ where: { examId, candidate: candidateScope }, orderBy: { createdAt: 'desc' }, omit: { content: true } }),
    alertSummary ? countMonitorAlertPeople({ examId, userId, manageable }) : Promise.resolve(undefined),
  ]);
  // These relations all reference the same scoped roster. Reuse its rows
  // instead of fetching a candidate's full team profile for each collection.
  const candidateById = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const missing = new Set<string>();
  function checkCandidate(row: { candidateId: string | null }) {
    if (row.candidateId && !candidateById.has(row.candidateId)) missing.add(row.candidateId);
  }
  loginRequests.forEach(checkCandidate);
  alerts.forEach(checkCandidate);
  cheatingRecords.forEach(checkCandidate);
  rooms.forEach(room => room.candidates.forEach(checkCandidate));

  // The parallel reads can straddle an import or a room reassignment. Resolve
  // any new references together, rechecking their room permissions.
  if (missing.size) {
    const added = await prisma.candidate.findMany({
      where: { ...candidateScope, id: { in: [...missing] } }, omit: { password: true },
    });
    for (const candidate of added) candidateById.set(candidate.id, candidate);
  }
  function withCandidates<T extends { candidateId: string | null }>(rows: T[]) {
    return rows.flatMap(row => {
      const candidate = row.candidateId && candidateById.get(row.candidateId);
      return candidate ? [{ ...row, candidate }] : [];
    });
  }

  const activeSessionIds = sessions.filter(session => !session.revokedAt && session.status !== 'FINISHED').map(session => session.id);
  const liveFrames = activeSessionIds.length
    ? await prisma.liveFrame.findMany({
        where: {
          examId,
          sessionId: { in: activeSessionIds },
          candidate: candidateScope,
          channel: { in: ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'] }
        },
        orderBy: { capturedAt: 'desc' }
      })
    : [];

  return { candidates, loginRequests: withCandidates(loginRequests), sessions, alerts: withCandidates(alerts), pendingAlertPeople, mediaSegments,
    rooms: rooms.map(room => ({ ...room, candidates: withCandidates(room.candidates) })),
    cheatingRecords: withCandidates(cheatingRecords), printJobs, liveFrames };
}
