import type { User } from '@prisma/client';
import { AuthError } from './auth';
import { prisma } from './db';
import { liveChannels, type LiveChannel } from './media-read-token';

type MediaReadAccess = {
  candidateId: string | null;
  examId: string | null;
  examRequireFrontCamera: boolean | number;
  examRequireMiniProgram: boolean | number;
  requireFrontCamera: boolean | number;
  requireSecondCamera: boolean | number;
  allowed: boolean | number | bigint | null;
  available: boolean | number | bigint | null;
};

const runtime = globalThis as typeof globalThis & { pendingMediaReadAccess?: Map<string, Promise<MediaReadAccess | undefined>> };
const pendingMediaReads = runtime.pendingMediaReadAccess ??= new Map<string, Promise<MediaReadAccess | undefined>>();

export async function authorizeMediaRead(user: Pick<User, 'id'>, sessionId: string, channel: string, checkLivePolicy = true) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !liveChannels.includes(channel as LiveChannel)) throw new AuthError('直播参数不正确', 400);
  // HLS requests playlists, initialization files and parts concurrently. Share
  // only the in-flight snapshot across all three channels. Each request still
  // checks its own channel policy; completed permission decisions are not cached.
  const key = JSON.stringify([user.id, sessionId]);
  let pending = pendingMediaReads.get(key);
  if (!pending) {
    pending = readMediaAccess(user.id, sessionId);
    pendingMediaReads.set(key, pending);
  }
  let session: MediaReadAccess | undefined;
  try { session = await pending; }
  finally { if (pendingMediaReads.get(key) === pending) pendingMediaReads.delete(key); }
  if (!session) throw new AuthError('请先登录', 401);
  if (!session.candidateId || !session.examId) throw new AuthError('客户端会话不存在', 404);
  if (!session.allowed) throw new AuthError('无权查看该考生画面', 403);
  if (checkLivePolicy && !session.available) throw new AuthError('该客户端会话的直播已停止', 409);
  if (checkLivePolicy && channel !== 'DESKTOP_SCREEN') {
    const required = channel === 'DESKTOP_CAMERA' ? session.requireFrontCamera : session.requireSecondCamera;
    if (!required) throw new AuthError('所在考室不要求该机位画面', 409);
  }
  return {
    candidateId: session.candidateId,
    examId: session.examId,
    exam: { requireFrontCamera: Boolean(session.examRequireFrontCamera), requireMiniProgram: Boolean(session.examRequireMiniProgram) }
  };
}

async function readMediaAccess(userId: string, sessionId: string) {
  // A single indexed statement replaces the session/exam, administrator,
  // proctor and room round trips for every HLS part or MediaMTX callback.
  // Read the account's current status and role in the same database snapshot.
  // Keep the room's WHERE EXISTS / LIMIT 1 shape used by Prisma findFirst;
  // multiple room assignments do not introduce a new ordering/policy rule.
  const now = new Date();
  const sessions = await prisma.$queryRaw<MediaReadAccess[]>`
    SELECT c.id AS candidateId, e.id AS examId,
      e.requireFrontCamera AS examRequireFrontCamera,
      e.requireMiniProgram AS examRequireMiniProgram,
      COALESCE(r.requireFrontCamera, e.requireFrontCamera) AS requireFrontCamera,
      COALESCE(r.requireSecondCamera, e.requireMiniProgram) AS requireSecondCamera,
      (cs.revokedAt IS NULL AND cs.status <> 'FINISHED' AND e.endAt > ${now}
        AND (NOT e.flexible OR e.contestRule IN ('XCPC', 'ACM')
          OR COALESCE(c.startedAt, cs.startedAt) IS NULL
          OR TIMESTAMPADD(MINUTE, e.durationMinutes, COALESCE(c.startedAt, cs.startedAt)) > ${now})) AS available,
      (u.role = 'SUPER_ADMIN'
        OR EXISTS (SELECT 1 FROM ExamAdministrator ea WHERE ea.examId = cs.examId AND ea.userId = u.id)
        OR EXISTS (
          SELECT 1 FROM ExamRoomCandidate rc
          INNER JOIN ExamRoom pr ON pr.id = rc.roomId AND pr.examId = cs.examId
          INNER JOIN ExamRoomProctor rp ON rp.roomId = pr.id AND rp.userId = u.id
          WHERE rc.candidateId = cs.candidateId
        )) AS allowed
    FROM \`User\` u
    LEFT JOIN ClientSession cs ON cs.id = ${sessionId}
    LEFT JOIN Exam e ON e.id = cs.examId
    LEFT JOIN Candidate c ON c.id = cs.candidateId AND c.examId = e.id
    LEFT JOIN ExamRoom r ON r.id = (
      SELECT room.id FROM ExamRoom room
      WHERE room.examId = cs.examId AND EXISTS (
        SELECT 1 FROM ExamRoomCandidate rc
        WHERE rc.roomId = room.id AND rc.candidateId = cs.candidateId
      )
      LIMIT 1
    )
    WHERE u.id = ${userId} AND u.status = 'ACTIVE'
    LIMIT 1
  `;
  return sessions[0];
}
