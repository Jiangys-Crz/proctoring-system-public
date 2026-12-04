import { Prisma, type ClientSession, type Exam } from '@prisma/client';
import { prisma } from './db';
import { effectiveEnd } from './contest-rules';

type MediaRow = Pick<ClientSession, 'id' | 'examId' | 'startedAt' | 'revokedAt' | 'status' | 'desktopTokenHash' | 'miniProgramTokenHash'
  | 'lastDesktopSeenAt' | 'lastMiniProgramSeenAt' | 'miniProgramOfflineAt'>
  & Pick<Exam, 'startAt' | 'endAt' | 'latestStartAt' | 'durationMinutes' | 'contestRule' | 'flexible'> & {
  candidateStartedAt: Date | null;
  examChangedSinceLogin: number | bigint;
  saveFullRecording: boolean | number;
  saveIncidentRecording: boolean | number;
  reactionEnabled: boolean | number;
  recordingsDeletedAt: Date | null;
  examNeedsFront: boolean | number;
  examNeedsSecond: boolean | number;
  roomId: string | null;
  roomNeedsFront: boolean | number | null;
  roomNeedsSecond: boolean | number | null;
  pairCode: string | null;
  claimedAt: Date | null;
  expiresAt: Date | null;
};

async function loadClientMediaSession(sessionId: string, recoveryPairCode?: string | null) {
  const pairFields = recoveryPairCode ? Prisma.sql`p.pairCode, p.claimedAt, p.expiresAt`
    : Prisma.sql`NULL AS pairCode, NULL AS claimedAt, NULL AS expiresAt`;
  const pairJoin = recoveryPairCode ? Prisma.sql`
    LEFT JOIN PairingSession p ON p.pairCode = ${recoveryPairCode} AND p.recoverySessionId = cs.id AND p.purpose = 'RECOVERY'
  ` : Prisma.empty;
  // Fetch the room's current camera policy and exact recovery code with the
  // session. Retain the same unordered room selection used by media reads.
  const [row] = await prisma.$queryRaw<MediaRow[]>`
    SELECT cs.id, cs.examId, cs.startedAt, cs.revokedAt, cs.status, cs.desktopTokenHash, cs.miniProgramTokenHash,
      cs.lastDesktopSeenAt, cs.lastMiniProgramSeenAt, cs.miniProgramOfflineAt,
      c.startedAt AS candidateStartedAt, e.startAt, e.endAt, e.latestStartAt, e.durationMinutes, e.contestRule, e.flexible,
      e.saveFullRecording, e.saveIncidentRecording, e.reactionEnabled, e.recordingsDeletedAt,
      (e.updatedAt >= cs.createdAt) AS examChangedSinceLogin,
      e.requireFrontCamera AS examNeedsFront, e.requireMiniProgram AS examNeedsSecond,
      r.id AS roomId, r.requireFrontCamera AS roomNeedsFront, r.requireSecondCamera AS roomNeedsSecond,
      ${pairFields}
    FROM ClientSession cs
    INNER JOIN Exam e ON e.id = cs.examId
    INNER JOIN Candidate c ON c.id = cs.candidateId AND c.examId = cs.examId
    LEFT JOIN ExamRoom r ON r.id = (
      SELECT room.id FROM ExamRoom room
      WHERE room.examId = cs.examId AND EXISTS (
        SELECT 1 FROM ExamRoomCandidate rc WHERE rc.roomId = room.id AND rc.candidateId = cs.candidateId
      )
      LIMIT 1
    )
    ${pairJoin}
    WHERE cs.id = ${sessionId}
    LIMIT 1
  `;
  if (!row) return null;
  const end = effectiveEnd({ ...row, flexible: Boolean(row.flexible) }, row.candidateStartedAt ?? row.startedAt);
  return {
    id: row.id, examId: row.examId, revokedAt: row.revokedAt, status: row.status,
    desktopTokenHash: row.desktopTokenHash, miniProgramTokenHash: row.miniProgramTokenHash,
    lastDesktopSeenAt: row.lastDesktopSeenAt, lastMiniProgramSeenAt: row.lastMiniProgramSeenAt,
    miniProgramOfflineAt: row.miniProgramOfflineAt, end,
    hasRoom: row.roomId !== null, examChangedSinceLogin: Boolean(row.examChangedSinceLogin),
    requireFrontCamera: Boolean(row.roomNeedsFront ?? row.examNeedsFront),
    requireSecondCamera: Boolean(row.roomNeedsSecond ?? row.examNeedsSecond),
    saveFullRecording: Boolean(row.saveFullRecording), saveIncidentRecording: Boolean(row.saveIncidentRecording),
    reactionEnabled: Boolean(row.reactionEnabled), recordingsDeletedAt: row.recordingsDeletedAt,
    recoveryPair: row.pairCode ? { pairCode: row.pairCode, claimedAt: row.claimedAt, expiresAt: row.expiresAt } : null,
  };
}

const shared = globalThis as typeof globalThis & { pendingClientMediaSessions?: Map<string, ReturnType<typeof loadClientMediaSession>> };
const pendingSessions = shared.pendingClientMediaSessions ??= new Map();

export function readClientMediaSession(sessionId: string, recoveryPairCode?: string | null) {
  if (recoveryPairCode) return loadClientMediaSession(sessionId, recoveryPairCode);
  // During a reconnect the screen, camera and media gateway can request the
  // same session together. Only share an outstanding query; the next request
  // after it settles must see revocations and changed room policies.
  const existing = pendingSessions.get(sessionId);
  if (existing) return existing;
  const query = loadClientMediaSession(sessionId).finally(() => pendingSessions.delete(sessionId));
  pendingSessions.set(sessionId, query);
  return query;
}

export function canPublishClientMedia(session: NonNullable<Awaited<ReturnType<typeof readClientMediaSession>>>, channel: string) {
  if (session.revokedAt || !session.hasRoom || session.status === 'FINISHED' || +session.end <= Date.now()) return false;
  return channel === 'DESKTOP_SCREEN' || (channel === 'DESKTOP_CAMERA' && session.requireFrontCamera)
    || (channel === 'MOBILE_CAMERA' && session.requireSecondCamera);
}
