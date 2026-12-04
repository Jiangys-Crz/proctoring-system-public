import type { Prisma } from '@prisma/client';
import type { CandidateLoginSubject } from './candidate-verify';
import { candidateLoginError, candidateStartDeadline, flexibleExam, type Timing } from './contest-rules';
import { prisma } from './db';
import { LoginFlowError } from './room-login-policy';

type Member = { memberStudentId: string | null; memberName: string | null } | null;
const timingSelect = { startAt: true, latestStartAt: true, endAt: true, durationMinutes: true, contestRule: true, flexible: true } as const;
const subjectSelect = { id: true, examId: true, startedAt: true, lateStartAllowedAt: true, status: true } as const;

function needsLateAdmission(exam: Timing, candidate: CandidateLoginSubject, now: Date) {
  return !candidate.startedAt && !candidate.lateStartAllowedAt && now > candidateStartDeadline(exam) && now < exam.endAt;
}

// Called with the candidate row locked. Returning the message lets the caller
// commit the pending request before sending the denial to the candidate.
export async function lockedLoginDenial(tx: Prisma.TransactionClient, exam: Timing, candidate: CandidateLoginSubject, member: Member, now: Date) {
  if (candidate.status === 'FINISHED') return '该考生的考试已经结束，不能再次登录';
  if (!needsLateAdmission(exam, candidate, now)) return candidateLoginError(exam, candidate.startedAt, now, false, candidate.lateStartAllowedAt);

  const reason = flexibleExam(exam) ? '已超过本场考试最晚开考时间' : '本场考试已开考超过 15 分钟';
  const prior = await tx.loginRequest.findFirst({
    where: { candidateId: candidate.id, lateAdmission: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true, rejectReason: true }
  });
  if (prior?.status === 'REJECTED') return reason + '，监考已拒绝本次登录。' + (prior.rejectReason || '');
  if (prior?.status !== 'REQUESTING') {
    await tx.loginRequest.create({ data: { candidateId: candidate.id, examId: candidate.examId, lateAdmission: true,
      memberName: member?.memberName, memberStudentId: member?.memberStudentId } });
    await tx.candidate.updateMany({ where: { id: candidate.id, status: { in: ['NOT_REQUESTED', 'REJECTED'] } }, data: { status: 'REQUESTING' } });
  }
  return reason + '，已向监考提交登录请求。请在监考允许继续考试后重新登录。';
}

export async function requireLoginAdmission(exam: Timing, candidate: CandidateLoginSubject, member: Member, publicTest = false) {
  const now = new Date();
  if (!publicTest && candidate.status === 'FINISHED') throw new LoginFlowError('该考生的考试已经结束，不能再次登录', 403);
  if (publicTest || !needsLateAdmission(exam, candidate, now)) {
    const error = candidateLoginError(exam, candidate.startedAt, now, publicTest, candidate.lateStartAllowedAt);
    if (error) throw new LoginFlowError(error, 403);
    return;
  }
  const denial = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Candidate WHERE id = ${candidate.id} FOR UPDATE`;
    const current = await tx.candidate.findUnique({ where: { id: candidate.id }, select: { ...subjectSelect, exam: { select: timingSelect } } });
    if (!current || current.examId !== candidate.examId) throw new LoginFlowError('考生不存在', 404);
    return lockedLoginDenial(tx, current.exam, current, member, new Date());
  }, { isolationLevel: 'ReadCommitted' });
  if (denial) throw new LoginFlowError(denial, 403);
}

export async function reviewLateAdmission(id: string, candidateId: string, approved: boolean, reason: string | undefined, reviewerId: string, reviewerName: string) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Candidate WHERE id = ${candidateId} FOR UPDATE`;
    const current = await tx.candidate.findUnique({ where: { id: candidateId }, select: { ...subjectSelect, exam: { select: timingSelect } } });
    const now = new Date();
    if (!current) throw new LoginFlowError('考生不存在', 404);
    if (approved && (current.status === 'FINISHED' || now >= current.exam.endAt)) throw new LoginFlowError('考试已经结束，不能继续考试', 409);
    const result = await tx.loginRequest.updateMany({
      where: { id, candidateId, lateAdmission: true, status: 'REQUESTING' },
      data: { status: approved ? 'APPROVED' : 'REJECTED', reviewMode: 'MANUAL', reviewedAt: now,
        reviewedById: reviewerId, reviewedByName: reviewerName, rejectReason: approved ? null : reason || null }
    });
    if (!result.count) throw new LoginFlowError('该迟到登录请求已处理', 409);
    // Changing admission never issues a session, approves materials or starts the clock.
    if (approved) await tx.candidate.update({ where: { id: candidateId }, data: { lateStartAllowedAt: now } });
    await tx.candidate.updateMany({ where: { id: candidateId, status: 'REQUESTING', sessions: { none: { revokedAt: null, status: { not: 'FINISHED' } } } },
      data: { status: approved ? 'NOT_REQUESTED' : 'REJECTED' } });
    return tx.loginRequest.findUniqueOrThrow({ where: { id } });
  }, { isolationLevel: 'ReadCommitted' });
}
