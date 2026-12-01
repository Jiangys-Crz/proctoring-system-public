import type { Prisma, User } from '@prisma/client';
import { prisma } from './db';

type ExamOperator = Pick<User, 'id' | 'role'>;

export function examManagementScope(user: ExamOperator): Prisma.ExamWhereInput {
  return user.role === 'SUPER_ADMIN' ? {} : { administrators: { some: { userId: user.id } } };
}

export function examAccessScope(user: ExamOperator): Prisma.ExamWhereInput {
  return user.role === 'SUPER_ADMIN' ? {} : { OR: [
    examManagementScope(user), { rooms: { some: { proctors: { some: { userId: user.id } } } } },
  ] };
}

export async function canManageExam(user: ExamOperator, examId: string, db: Pick<Prisma.TransactionClient, 'examAdministrator'> = prisma) {
  return user.role === 'SUPER_ADMIN' || Boolean(await db.examAdministrator.findUnique({
    where: { examId_userId: { examId, userId: user.id } }, select: { examId: true },
  }));
}

export async function getExamAccess(user: ExamOperator, examId: string) {
  if (user.role === 'SUPER_ADMIN') return { accessible: true, manageable: true };
  const exam = await prisma.exam.findFirst({ where: { id: examId, ...examAccessScope(user) },
    select: { _count: { select: { administrators: { where: { userId: user.id } } } } } });
  return { accessible: Boolean(exam), manageable: Boolean(exam?._count.administrators) };
}

export async function canAccessExam(user: ExamOperator, examId: string) {
  return (await getExamAccess(user, examId)).accessible;
}

export async function canAccessHydroProblem(user: ExamOperator, hydroProblemId: string, examId?: string) {
  if (user.role === 'SUPER_ADMIN') return true;
  if (!examId) return false;
  return Boolean(await prisma.examProblem.findFirst({
    where: { examId, hydroProblemId, exam: examManagementScope(user) }, select: { id: true },
  }));
}

export async function canAccessCandidate(user: ExamOperator, candidateId: string) {
  if (user.role === 'SUPER_ADMIN') return true;
  const allowed = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT c.id FROM Candidate c
    WHERE c.id = ${candidateId} AND (
      EXISTS (SELECT 1 FROM ExamAdministrator a WHERE a.examId = c.examId AND a.userId = ${user.id})
      OR EXISTS (
        SELECT 1 FROM ExamRoomCandidate rc
        INNER JOIN ExamRoom r ON r.id = rc.roomId AND r.examId = c.examId
        INNER JOIN ExamRoomProctor p ON p.roomId = r.id AND p.userId = ${user.id}
        WHERE rc.candidateId = c.id
      )
    )`;
  return allowed.length > 0;
}

export function candidateRoomScope(examId: string, userId: string): Prisma.CandidateWhereInput {
  return { examId, rooms: { some: { room: { examId, proctors: { some: { userId } } } } } };
}

export async function monitorCandidateScope(user: ExamOperator, examId?: string): Promise<Prisma.CandidateWhereInput> {
  if (user.role === 'SUPER_ADMIN') return examId ? { examId } : {};
  const proctored = examId ? candidateRoomScope(examId, user.id) : { id: { in: await proctoredCandidateIds(user.id) } };
  return { ...(examId ? { examId } : {}), OR: [{ exam: examManagementScope(user) }, proctored] };
}

export function monitorRoomScope(user: ExamOperator, examId?: string): Prisma.ExamRoomWhereInput {
  return { ...(examId ? { examId } : {}), ...(user.role === 'SUPER_ADMIN' ? {} : { OR: [
    { exam: examManagementScope(user) }, { proctors: { some: { userId: user.id } } },
  ] }) };
}

export async function proctoredCandidateIds(userId: string) {
  const rows = await prisma.$queryRaw<{ candidateId: string }[]>`
    SELECT DISTINCT rc.candidateId FROM ExamRoomCandidate rc
    INNER JOIN Candidate c ON c.id = rc.candidateId
    INNER JOIN ExamRoom r ON r.id = rc.roomId AND r.examId = c.examId
    INNER JOIN ExamRoomProctor p ON p.roomId = r.id AND p.userId = ${userId}
  `;
  return rows.map(row => row.candidateId);
}
