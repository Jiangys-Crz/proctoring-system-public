import { Prisma, type Candidate, type Exam, type RoomLoginMode } from '@prisma/client';
import { PUBLIC_TEST_MARKER } from './public-test';

type SqlBoolean = boolean | number | bigint;
type RoomPolicyRow = {
  publicTest: SqlBoolean | null;
  requireFrontCamera: SqlBoolean | null;
  requireSecondCamera: SqlBoolean | null;
  loginMode: RoomLoginMode | null;
};

type PolicyReader = Pick<Prisma.TransactionClient, '$queryRaw'>;

function publicTestMarker(examId: string) {
  return Prisma.sql`JSON_TYPE(JSON_EXTRACT(marker.value, '$.examId')) = 'STRING'
    AND CAST(JSON_UNQUOTE(JSON_EXTRACT(marker.value, '$.examId')) AS BINARY) = CAST(${examId} AS BINARY)`;
}

function roomPolicyJoins(examId: string, candidateId: string) {
  return Prisma.sql`LEFT JOIN SystemSetting marker ON marker.\`key\` = ${PUBLIC_TEST_MARKER}
    LEFT JOIN (
      SELECT assigned.requireFrontCamera, assigned.requireSecondCamera, assigned.loginMode
      FROM ExamRoom assigned
      WHERE assigned.examId = ${examId} AND EXISTS (
        SELECT 1 FROM ExamRoomCandidate membership
        WHERE membership.roomId = assigned.id AND membership.candidateId = ${candidateId}
      )
      LIMIT 1
    ) AS room ON TRUE`;
}

/** Read the current test marker and room overrides on the session transaction. */
export async function readSessionRoomPolicy(tx: PolicyReader, examId: string, candidateId: string) {
  const [settings] = await tx.$queryRaw<RoomPolicyRow[]>`
    SELECT ${publicTestMarker(examId)} AS publicTest,
      room.requireFrontCamera, room.requireSecondCamera, room.loginMode
    FROM (SELECT 1 AS anchor) AS session_context
    ${roomPolicyJoins(examId, candidateId)}
  `;
  return {
    publicTest: Boolean(settings?.publicTest),
    requireFrontCamera: settings?.requireFrontCamera == null ? null : Boolean(settings.requireFrontCamera),
    requireSecondCamera: settings?.requireSecondCamera == null ? null : Boolean(settings.requireSecondCamera),
    loginMode: settings?.loginMode ?? null,
  };
}

type HeartbeatRow = Pick<Exam, 'id' | 'updatedAt' | 'startAt' | 'latestStartAt' | 'endAt' | 'durationMinutes' | 'contestRule' | 'platform'>
  & Partial<Pick<Exam, 'platformBaseUrl' | 'platformContestId' | 'browserPolicy'>>
  & Pick<RoomPolicyRow, 'publicTest'> & {
    flexible: SqlBoolean;
    requireFrontCamera: SqlBoolean;
    requireSecondCamera: SqlBoolean;
    candidateStatus: Candidate['status'];
    candidateStartedAt: Date | null;
    candidateAbnormal: SqlBoolean;
    retryId?: string | null;
  };

/** Read a single current policy snapshot after the session has been locked and authenticated. */
export async function readHeartbeatContext(tx: PolicyReader, session: { id: string; examId: string; candidateId: string }, desktop: boolean) {
  const browserFields = desktop ? Prisma.sql`e.platformBaseUrl, e.platformContestId, e.browserPolicy,
    CASE WHEN e.platform IN ('NOVAJUDGE', 'HYDRO_BROWSER') THEN (
      SELECT ticket.id FROM OJLoginTicket ticket WHERE ticket.sessionId = ${session.id} AND ticket.status = 'ISSUED'
        AND ticket.examId = e.id AND ticket.candidateId = c.id
      ORDER BY ticket.createdAt DESC, ticket.id DESC LIMIT 1
    ) END AS retryId,` : Prisma.empty;
  const [row] = await tx.$queryRaw<HeartbeatRow[]>`
    SELECT e.id, e.updatedAt, e.startAt, e.latestStartAt, e.endAt, e.durationMinutes, e.contestRule, e.platform, e.flexible,
      ${browserFields}
      c.status AS candidateStatus, c.abnormal AS candidateAbnormal, c.startedAt AS candidateStartedAt,
      ${publicTestMarker(session.examId)} AS publicTest,
      COALESCE(room.requireFrontCamera, e.requireFrontCamera) AS requireFrontCamera,
      COALESCE(room.requireSecondCamera, e.requireMiniProgram) AS requireSecondCamera
    FROM Exam e
    INNER JOIN Candidate c ON c.id = ${session.candidateId} AND c.examId = e.id
    ${roomPolicyJoins(session.examId, session.candidateId)}
    WHERE e.id = ${session.examId}
  `;
  if (!row) return null;
  const { candidateStatus, candidateAbnormal, candidateStartedAt, publicTest, requireFrontCamera, requireSecondCamera, retryId, ...exam } = row;
  return {
    exam: { ...exam, flexible: Boolean(exam.flexible) },
    candidate: { status: candidateStatus, abnormal: Boolean(candidateAbnormal), startedAt: candidateStartedAt },
    publicTest: Boolean(publicTest), requireFrontCamera: Boolean(requireFrontCamera), requireSecondCamera: Boolean(requireSecondCamera),
    ojLoginRetryId: retryId ?? null,
  };
}
