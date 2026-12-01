import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { LoginFlowError } from './room-login-policy';

type Db = Pick<Prisma.TransactionClient, 'exam' | 'examRoom' | 'systemSetting'>;
type Exam = { id: string; ipLoginRestrictionEnabled: boolean };
type Room = { id: string; name: string };
const roomIpKeyPrefix = 'room-login-ip:';
const key = (examId: string, roomId: string) => `${roomIpKeyPrefix}${examId}:${roomId}`;

export async function roomLoginIpPolicies(db: Db, exam: Exam, rooms: readonly Room[]) {
  if (!rooms.length) return [];
  const settings = await db.systemSetting.findMany({ where: { key: { in: rooms.map(room => key(exam.id, room.id)) } }, select: { key: true, value: true } });
  const configured = new Map(settings.map(row => [row.key, (row.value as { enabled?: unknown })?.enabled]));
  return rooms.map(room => {
    const override = configured.get(key(exam.id, room.id));
    return { ...room, enabled: typeof override === 'boolean' ? override : exam.ipLoginRestrictionEnabled };
  });
}

export async function setRoomLoginIpPolicy(db: Db, examId: string, roomId: string, enabled: boolean) {
  const value = { enabled };
  await db.systemSetting.upsert({ where: { key: key(examId, roomId) },
    create: { key: key(examId, roomId), value }, update: { value } });
}

export async function setAllRoomLoginIpPolicies(db: Pick<Prisma.TransactionClient, '$executeRaw'>, examId: string, enabled: boolean) {
  const value = JSON.stringify({ enabled });
  await db.$executeRaw`
    INSERT INTO SystemSetting (\`key\`, value, createdAt, updatedAt)
    SELECT CONCAT(${roomIpKeyPrefix}, r.examId, ':', r.id), CAST(${value} AS JSON), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
    FROM ExamRoom r WHERE r.examId = ${examId} ORDER BY r.id
    ON DUPLICATE KEY UPDATE value = CAST(${value} AS JSON), updatedAt = UTC_TIMESTAMP(3)
  `;
}

export async function examRoomLoginIpPolicies(examId: string, db: Db = prisma) {
  const [exam, rooms] = await Promise.all([
    db.exam.findUnique({ where: { id: examId }, select: { id: true, ipLoginRestrictionEnabled: true } }),
    db.examRoom.findMany({ where: { examId }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
  ]);
  if (!exam) throw new LoginFlowError('考试不存在', 404);
  return { defaultEnabled: exam.ipLoginRestrictionEnabled, rooms: await roomLoginIpPolicies(db, exam, rooms) };
}

export async function candidateLoginIpEnabled(db: Pick<Prisma.TransactionClient, '$queryRaw'>, examId: string, candidateId: string) {
  // MAX retains any enabled assignment. An unassigned candidate inherits the
  // exam default, and an explicit false room override remains authoritative.
  const [row] = await db.$queryRaw<Array<{ enabled: boolean | number | bigint }>>`
    SELECT COALESCE(MAX(CASE
      WHEN room.id IS NULL THEN NULL
      WHEN JSON_TYPE(JSON_EXTRACT(setting.value, '$.enabled')) = 'BOOLEAN'
        THEN JSON_UNQUOTE(JSON_EXTRACT(setting.value, '$.enabled')) = 'true'
      ELSE exam.ipLoginRestrictionEnabled
    END), MAX(exam.ipLoginRestrictionEnabled)) AS enabled
    FROM Exam exam
    LEFT JOIN ExamRoomCandidate rc ON rc.candidateId = ${candidateId}
    LEFT JOIN ExamRoom room ON room.id = rc.roomId AND room.examId = exam.id
    LEFT JOIN SystemSetting setting
      ON setting.\`key\` = CONCAT(${roomIpKeyPrefix}, exam.id, ':', room.id)
      AND CAST(setting.\`key\` AS BINARY) = CAST(CONCAT(${roomIpKeyPrefix}, exam.id, ':', room.id) AS BINARY)
    WHERE exam.id = ${examId}
    GROUP BY exam.id
  `;
  if (!row) throw new LoginFlowError('考试不存在', 404);
  return Boolean(row.enabled);
}

export function restrictedCandidateWhere(examId: string, policy: { defaultEnabled: boolean; rooms: readonly { id: string; enabled: boolean }[] }): Prisma.CandidateWhereInput {
  return { OR: [
    { rooms: { some: { roomId: { in: policy.rooms.filter(room => room.enabled).map(room => room.id) }, room: { examId } } } },
    ...(policy.defaultEnabled ? [{ rooms: { none: { room: { examId } } } }] : []),
  ] };
}
