import type { Prisma, RoomLoginMode } from '@prisma/client';
import { PUBLIC_TEST_MARKER } from './public-test';

type RoomPolicyRow = {
  publicTest: number | bigint | null;
  requireFrontCamera: boolean | number | bigint | null;
  requireSecondCamera: boolean | number | bigint | null;
  loginMode: RoomLoginMode | null;
};

/** Read the current test marker and room overrides on the session transaction. */
export async function readSessionRoomPolicy(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, examId: string, candidateId: string) {
  const [settings] = await tx.$queryRaw<RoomPolicyRow[]>`
    SELECT JSON_TYPE(JSON_EXTRACT(marker.value, '$.examId')) = 'STRING'
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(marker.value, '$.examId')) AS BINARY) = CAST(${examId} AS BINARY) AS publicTest,
      room.requireFrontCamera, room.requireSecondCamera, room.loginMode
    FROM (SELECT 1 AS anchor) AS session_context
    LEFT JOIN SystemSetting marker ON marker.\`key\` = ${PUBLIC_TEST_MARKER}
    LEFT JOIN (
      SELECT assigned.requireFrontCamera, assigned.requireSecondCamera, assigned.loginMode
      FROM ExamRoom assigned
      WHERE assigned.examId = ${examId} AND EXISTS (
        SELECT 1 FROM ExamRoomCandidate rc
        WHERE rc.roomId = assigned.id AND rc.candidateId = ${candidateId}
      )
      LIMIT 1
    ) AS room ON TRUE
  `;
  return {
    publicTest: Boolean(settings?.publicTest),
    requireFrontCamera: settings?.requireFrontCamera == null ? null : Boolean(settings.requireFrontCamera),
    requireSecondCamera: settings?.requireSecondCamera == null ? null : Boolean(settings.requireSecondCamera),
    loginMode: settings?.loginMode ?? null,
  };
}
