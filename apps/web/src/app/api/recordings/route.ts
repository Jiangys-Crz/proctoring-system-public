import { UploadSecurityError } from '@/lib/upload-security';
import { DeleteRecordingsSchema, deleteRecordings, RECORDING_CHANNELS } from '@/lib/recording-deletion';
import { assertReleaseRequestOrigin } from '@/lib/desktop-releases';
import { publicTestExamId } from '@/lib/public-test';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canAccessCandidate, canAccessExam, examAccessScope, monitorCandidateScope, monitorRoomScope } from '@/lib/permissions';
import { publicObjectUrl } from '@/lib/storage';
import { options, fail, ok, toErrorMessage, parseBody, RequestParseError } from '@/lib/http';
import { evidenceForAlerts } from '@/lib/alert-evidence';

type CandidateRow = {
  id: string;
  name: string | null;
  teamName: string | null;
  examNumber: string;
  seatNo: string;
};

const candidateSelect = { id: true, name: true, teamName: true, examNumber: true, seatNo: true } as const;

function candidateName(candidate: CandidateRow) {
  return candidate.teamName || candidate.name || candidate.examNumber;
}

function alertKind(message: string, type: string) {
  if (message) return message.endsWith('异常') || message.endsWith('掉线') ? message : `${message}异常`;
  const map: Record<string, string> = {
    SCREEN_SWITCH: '切屏异常',
    SCREEN_CAPTURE_LOST: '电脑屏幕异常',
    CAMERA_CAPTURE_LOST: '电脑前置摄像头异常',
    MOBILE_CAMERA_LOST: '第二机位异常',
    PROCESS_POLICY: '进程异常',
    NETWORK_POLICY: '网络异常',
    PERIPHERAL_CHANGED: '外设异常',
    VIRTUAL_MACHINE: '虚拟机异常',
    CLIENT_OFFLINE: '客户端掉线',
    SECOND_CAMERA_OFFLINE: '第二机位掉线',
    MANUAL_NOTE: '人工记录异常',
    OJ_LOGIN_FAILED: '考试浏览器登录失败'
  };
  return map[type] || `${type}异常`;
}

function recordingName(candidate: CandidateRow, memberName: string | null, message: string, type: string) {
  const kind = alertKind(message, type);
  if (candidate.teamName) return `${candidate.teamName}队伍${memberName || candidate.name || '成员'}${kind}`;
  return `${candidateName(candidate)}同学${kind}`;
}

async function candidateRecordings(candidate: CandidateRow, page: number, pageSize: number, loadAll: boolean) {
  const where = { candidateId: candidate.id, evidenceDeletedAt: null };
  const [total, alerts] = await Promise.all([
    loadAll ? null : prisma.alert.count({ where }),
    prisma.alert.findMany({
      where,
      select: {
        id: true, examId: true, candidateId: true, sessionId: true, message: true, type: true, evidencePath: true,
        evidenceDeletedAt: true, createdAt: true, acknowledgedAt: true,
        session: { select: { memberName: true } }
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(loadAll ? {} : { skip: (page - 1) * pageSize, take: pageSize })
    })
  ]);
  const evidenceByAlert = await evidenceForAlerts(alerts);
  const explicitPaths = new Map<string, ReturnType<typeof publicObjectUrl>>();
  const items = await Promise.all(alerts.map(async (alert) => {
    const evidence = evidenceByAlert.get(alert.id);
    // The segment's URL is already signed. Several historical alerts may also
    // point to the same explicitly pinned evidence file.
    if (alert.evidencePath && !explicitPaths.has(alert.evidencePath)) explicitPaths.set(alert.evidencePath, publicObjectUrl(alert.evidencePath));
    const evidencePath = alert.evidencePath ? (await explicitPaths.get(alert.evidencePath)) || alert.evidencePath
      : evidence?.segments[0]?.objectPath || null;
    return {
      id: alert.id,
      name: recordingName(candidate, alert.session?.memberName || null, alert.message, alert.type),
      message: alert.message,
      type: alert.type,
      objectPath: evidencePath,
      evidence,
      createdAt: alert.createdAt,
      acknowledgedAt: alert.acknowledgedAt
    };
  }));
  return { items, total: total ?? alerts.length, page, pageSize: loadAll ? alerts.length : pageSize };
}

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const searchParams = new URL(request.url).searchParams;
    const examId = searchParams.get('examId');
    if (examId !== null && (!examId || examId.length > 191)) return fail('考试编号无效', 400);
    if (examId && !await canAccessExam(user, examId)) return fail('无权查看该考试录像', 403);
    const candidateId = searchParams.get('candidateId');
    if (candidateId) {
      if (!(await canAccessCandidate(user, candidateId))) return fail('无权查看该考生录像', 403);
      const candidate = await prisma.candidate.findFirst({ where: { id: candidateId, ...(examId ? { examId } : {}) }, select: candidateSelect });
      if (!candidate) return fail('考生不存在', 404);
      const loadAll = searchParams.get('all') === '1';
      const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(50, Math.max(10, Number.parseInt(searchParams.get('pageSize') || '20', 10) || 20));
      return ok(await candidateRecordings(candidate, page, pageSize, loadAll));
    }

    const candidateScope = await monitorCandidateScope(user, examId ?? undefined);
    const exams = await prisma.exam.findMany({
      where: { AND: [examAccessScope(user), { id: { not: await publicTestExamId() } }, ...(examId ? [{ id: examId }] : [])] },
      select: {
        id: true, name: true, startAt: true, endAt: true,
        administrators: { where: { userId: user.id }, select: { userId: true } },
        rooms: {
          where: monitorRoomScope(user),
          select: {
            id: true, name: true,
            candidates: {
              where: { candidate: candidateScope },
              select: { candidateId: true }, orderBy: { candidate: { examNumber: 'asc' } }
            }
          },
          orderBy: { name: 'asc' }
        },
        candidates: { where: candidateScope, select: candidateSelect, orderBy: [{ examNumber: 'asc' }] }
      },
      orderBy: { startAt: 'desc' }
    });
    if (!exams.length) return ok([]);
    const examIds = exams.map(exam => exam.id);
    const manageableExamIds = new Set(exams.filter(exam => user.role === 'SUPER_ADMIN' || exam.administrators.length).map(exam => exam.id));
    const candidateIds = exams.flatMap((exam) => exam.candidates.map((candidate) => candidate.id));
    const now = new Date();
    const [countRows, mediaCounts, cleanupCounts, archives] = await Promise.all([
      candidateIds.length ? prisma.alert.groupBy({
        by: ['candidateId'], where: { candidateId: { in: candidateIds }, evidenceDeletedAt: null }, _count: { _all: true }
      }) : [],
      prisma.mediaSegment.groupBy({
        by: ['examId', 'candidateId', 'fullRecording'],
        where: { examId: { in: examIds }, candidate: candidateScope, deletedAt: null, channel: { in: [...RECORDING_CHANNELS] },
          OR: [{ liveRecordingExpiresAt: null }, { liveRecordingExpiresAt: { gt: now } }] },
        _count: { _all: true }, _sum: { byteSize: true }, _min: { liveRecordingExpiresAt: true },
      }),
      manageableExamIds.size ? prisma.fileDeletionJob.groupBy({ by: ['examId'], where: { examId: { in: [...manageableExamIds] }, kind: 'MEDIA', completedAt: null }, _count: { _all: true, lastError: true } }) : [],
      prisma.fullRecordingArchive.groupBy({
        by: ['examId', 'candidateId'], where: { examId: { in: examIds }, candidate: candidateScope, exam: { recordingsDeletedAt: null }, expiresAt: { gt: now } },
        _count: { _all: true }, _sum: { byteSize: true }, _min: { expiresAt: true },
      }),
    ]);
    const counts = new Map(countRows.map((row) => [row.candidateId || '', row._count._all]));
    const mediaByExam = new Map<string, { count: number; bytes: number; fullCount: number; nextExpiry: Date | null }>();
    const fullByCandidate = new Map<string, number>();
    const recordingCandidates = new Set<string>();
    for (const row of mediaCounts) {
      const summary = mediaByExam.get(row.examId) || { count: 0, bytes: 0, fullCount: 0, nextExpiry: null };
      summary.count += row._count._all;
      summary.bytes += row._sum.byteSize || 0;
      if (row.fullRecording && row.candidateId && row._min.liveRecordingExpiresAt) {
        const expires = row._min.liveRecordingExpiresAt;
        if (!summary.nextExpiry || expires < summary.nextExpiry) summary.nextExpiry = expires;
        recordingCandidates.add(`${row.examId}:${row.candidateId}`);
      }
      mediaByExam.set(row.examId, summary);
    }
    for (const row of archives) {
      const summary = mediaByExam.get(row.examId) || { count: 0, bytes: 0, fullCount: 0, nextExpiry: null };
      summary.fullCount += row._count._all;
      summary.bytes += Number(row._sum.byteSize || 0);
      const expires = row._min.expiresAt;
      if (expires && (!summary.nextExpiry || expires < summary.nextExpiry)) summary.nextExpiry = expires;
      mediaByExam.set(row.examId, summary);
      const candidateKey = `${row.examId}:${row.candidateId}`;
      fullByCandidate.set(candidateKey, row._count._all);
      recordingCandidates.add(candidateKey);
    }
    const cleanupByExam = new Map(cleanupCounts.map(row => [row.examId, row._count]));
    return ok(exams.map((exam) => {
      const media = mediaByExam.get(exam.id);
      const fullCount = (candidateId: string) => fullByCandidate.get(`${exam.id}:${candidateId}`) || 0;
      const allowedCandidates = new Map(exam.candidates.map((candidate) => [candidate.id, candidate]));
      const roomCandidateIds = new Set<string>();
      const rooms = exam.rooms.map((room) => {
        const candidates = room.candidates
          .flatMap(({ candidateId }) => {
            const candidate = allowedCandidates.get(candidateId);
            if (!candidate) return [];
            roomCandidateIds.add(candidate.id);
            return [{
              id: candidate.id,
              name: candidate.name,
              teamName: candidate.teamName,
              examNumber: candidate.examNumber,
              seatNo: candidate.seatNo,
              recordingCount: counts.get(candidate.id) || 0,
              fullRecordingCount: fullCount(candidate.id),
              hasFullRecordings: recordingCandidates.has(`${exam.id}:${candidate.id}`),
              recordings: []
            }];
          })
          .filter((candidate) => candidate.recordingCount || candidate.hasFullRecordings);
        return {
          id: room.id,
          name: room.name,
          recordingCount: candidates.reduce((total, candidate) => total + candidate.recordingCount, 0),
          hasFullRecordings: candidates.some(candidate => candidate.hasFullRecordings),
          fullRecordingCount: candidates.reduce((total, candidate) => total + candidate.fullRecordingCount, 0),
          candidates
        };
      }).filter((room) => room.recordingCount || room.hasFullRecordings);
      const unassignedCandidates = exam.candidates
        .filter((candidate) => !roomCandidateIds.has(candidate.id))
        .map((candidate) => ({
          id: candidate.id,
          name: candidate.name,
          teamName: candidate.teamName,
          examNumber: candidate.examNumber,
          seatNo: candidate.seatNo,
          recordingCount: counts.get(candidate.id) || 0,
          fullRecordingCount: fullCount(candidate.id),
          hasFullRecordings: recordingCandidates.has(`${exam.id}:${candidate.id}`),
          recordings: []
        }))
        .filter((candidate) => candidate.recordingCount || candidate.hasFullRecordings);
      if (unassignedCandidates.length) {
        rooms.push({
          id: '__unassigned',
          name: '未分配考室',
          recordingCount: unassignedCandidates.reduce((total, candidate) => total + candidate.recordingCount, 0),
          hasFullRecordings: unassignedCandidates.some(candidate => candidate.hasFullRecordings),
          fullRecordingCount: unassignedCandidates.reduce((total, candidate) => total + candidate.fullRecordingCount, 0),
          candidates: unassignedCandidates
        });
      }
      return {
        id: exam.id,
        name: exam.name,
        startAt: exam.startAt,
        endAt: exam.endAt,
        canDelete: manageableExamIds.has(exam.id) && exam.endAt <= now,
        mediaCount: media?.count || 0,
        bytes: media?.bytes || 0,
        fullRecordingCount: media?.fullCount || 0,
        hasFullRecordings: rooms.some(room => room.hasFullRecordings),
        fullRecordingNextExpiry: media?.nextExpiry || null,
        cleanupPending: cleanupByExam.get(exam.id)?._all || 0,
        cleanupFailed: cleanupByExam.get(exam.id)?.lastError || 0,
        recordingCount: rooms.reduce((total, room) => total + room.recordingCount, 0),
        rooms
      };
    }).filter((exam) => Boolean(examId) || exam.recordingCount > 0 || exam.mediaCount > 0 || exam.hasFullRecordings || exam.cleanupPending > 0));
  } catch (error) {
    if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;

export async function DELETE(request: Request) {
  try {
    const user = await requireUser(request); assertReleaseRequestOrigin(request);
    return ok(await deleteRecordings(user, await parseBody(request, DeleteRecordingsSchema)));
  } catch (error) {
    if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail('请选择录像或考试', 400);
    return fail(toErrorMessage(error), 500);
  }
}
