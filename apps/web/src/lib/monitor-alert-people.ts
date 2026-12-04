import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { evidenceForAlerts } from './alert-evidence';
import { publicObjectUrl } from './storage';
import { refreshCandidateAlertStatus, withAlertStatusWrite } from './alert-acknowledgement';

type Scope = { examId: string; userId: string; manageable: boolean; roomId?: string };
type Filters = { status: 'pending' | 'all'; page: number; pageSize: number };
type CandidateLabel = { id: string; name: string | null; teamName: string | null; examNumber: string };

function candidateRoomFilter({ userId, manageable, roomId }: Scope) {
  if (manageable && !roomId) return Prisma.empty;
  const assigned = manageable ? Prisma.empty : Prisma.sql`AND EXISTS (
    SELECT 1 FROM ExamRoomProctor p WHERE p.roomId = r.id AND p.userId = ${userId})`;
  return Prisma.sql`AND EXISTS (
    SELECT 1 FROM ExamRoomCandidate rc INNER JOIN ExamRoom r ON r.id = rc.roomId
    WHERE rc.candidateId = c.id AND r.examId = c.examId
    ${roomId ? Prisma.sql`AND r.id = ${roomId}` : Prisma.empty} ${assigned})`;
}

// Probe the indexed (candidateId, acknowledgedAt) pair once per visible candidate.
// Repeated alerts from one candidate must never crowd others out of the badge.
export async function countMonitorAlertPeople(scope: Scope, status: Filters['status'] = 'pending') {
  const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM Candidate c WHERE c.examId = ${scope.examId} ${candidateRoomFilter(scope)}
      AND (SELECT 1 FROM Alert a WHERE a.candidateId = c.id AND a.examId = ${scope.examId}
        ${status === 'pending' ? Prisma.sql`AND a.acknowledgedAt IS NULL` : Prisma.empty} LIMIT 1) IS NOT NULL
  `;
  return Number(row.n);
}

export async function listMonitorAlertPeople(scope: Scope, { status, page, pageSize }: Filters) {
  const pending = status === 'pending';
  type Row = CandidateLabel & { totalCount: bigint; pendingCount: bigint; latestAt: Date; totalPeople: bigint };
  const open = pending ? Prisma.sql`AND a.acknowledgedAt IS NULL` : Prisma.empty;
  // The badge and the page both start from the scoped roster. Rank by the
  // newest matching event, then count the full history only for this page.
  const rows = await prisma.$queryRaw<Row[]>`
    WITH pageRows AS (
      SELECT c.id, c.name, c.teamName, c.examNumber, c.examId, COUNT(*) OVER () AS totalPeople,
        (SELECT a.createdAt FROM Alert a WHERE a.candidateId = c.id AND a.examId = c.examId ${open}
         ORDER BY a.createdAt DESC LIMIT 1) AS latestAt
      FROM Candidate c WHERE c.examId = ${scope.examId} ${candidateRoomFilter(scope)}
        AND (SELECT 1 FROM Alert a WHERE a.candidateId = c.id AND a.examId = c.examId ${open} LIMIT 1) IS NOT NULL
      ORDER BY latestAt DESC, c.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    )
    SELECT p.*,
      (SELECT COUNT(*) FROM Alert a WHERE a.candidateId = p.id AND a.examId = p.examId) AS totalCount,
      (SELECT COUNT(*) FROM Alert a WHERE a.candidateId = p.id AND a.examId = p.examId AND a.acknowledgedAt IS NULL) AS pendingCount
    FROM pageRows p ORDER BY p.latestAt DESC, p.id
  `;
  const people = rows.map(({ id, name, teamName, examNumber, latestAt, totalCount, pendingCount }) => ({
    candidateId: id, candidate: { id, name, teamName, examNumber }, latestAt,
    totalCount: Number(totalCount), pendingCount: Number(pendingCount),
  }));
  const totalPeople = rows.length ? Number(rows[0].totalPeople) : page === 1 ? 0 : await countMonitorAlertPeople(scope, status);
  return { people, totalPeople, page, pageSize };
}

function scopedCandidate(scope: Scope, id: string): Prisma.CandidateWhereInput {
  const { examId, userId, manageable, roomId } = scope;
  return { examId, id, ...(manageable && !roomId ? {} : { rooms: { some: { room: {
    examId, ...(roomId ? { id: roomId } : {}), ...(manageable ? {} : { proctors: { some: { userId } } }),
  } } } }) };
}

export async function listCandidateAlerts(scope: Scope, id: string, { status, page, pageSize }: Filters) {
  const where = { examId: scope.examId, candidateId: id, ...(status === 'pending' ? { acknowledgedAt: null } : {}) };
  return prisma.$transaction(async tx => {
    const candidate = await tx.candidate.findFirst({ where: scopedCandidate(scope, id), select: { id: true, name: true, teamName: true, examNumber: true } });
    if (!candidate) return null;
    const total = await tx.alert.count({ where });
    const alerts = await tx.alert.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize, take: pageSize,
      select: { id: true, sessionId: true, candidateId: true, type: true, message: true, severity: true, createdAt: true, acknowledgedAt: true } });
    return { items: alerts.map(alert => ({ ...alert, candidate, evidencePath: null })), total, page, pageSize };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function monitorAlertDetail(scope: Scope, candidateId: string, alertId: string, view: 'segments' | 'playback' = 'segments') {
  const alert = await prisma.alert.findFirst({ where: { id: alertId, examId: scope.examId, candidateId, candidate: scopedCandidate(scope, candidateId) },
    include: { candidate: { select: { id: true, name: true, teamName: true, examNumber: true } } } });
  if (!alert) return null;
  const evidence = (await evidenceForAlerts([alert], view)).get(alert.id);
  return { item: { ...alert, evidence, evidencePath: view === 'playback' ? null : await publicObjectUrl(alert.evidencePath) } };
}

export async function acknowledgeCandidateAlerts(scope: Scope, id: string, ids: string[]) {
  return withAlertStatusWrite(async tx => {
    // Match the existing session/candidate locking order and recompute status
    // once for the explicitly reviewed snapshot, including on concurrent writes.
    await tx.$queryRaw`SELECT s.id FROM ClientSession s WHERE s.candidateId = ${id} AND s.examId = ${scope.examId}
      AND EXISTS (SELECT 1 FROM Candidate c WHERE c.id = s.candidateId AND c.examId = s.examId ${candidateRoomFilter(scope)})
      ORDER BY s.id FOR UPDATE`;
    const visible = await tx.$queryRaw<{ id: string }[]>`SELECT c.id FROM Candidate c
      WHERE c.id = ${id} AND c.examId = ${scope.examId} ${candidateRoomFilter(scope)} FOR UPDATE`;
    if (!visible.length) return null;
    const where = { examId: scope.examId, candidateId: id, id: { in: ids } };
    if (await tx.alert.count({ where }) !== ids.length) return null;
    const acknowledgedAt = new Date();
    const { count } = await tx.alert.updateMany({ where: { ...where, acknowledgedAt: null }, data: { acknowledgedAt } });
    if (count) await refreshCandidateAlertStatus(tx, id, acknowledgedAt, true);
    return { count, acknowledgedAt };
  });
}
