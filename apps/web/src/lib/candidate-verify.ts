import type { Candidate, Exam } from '@prisma/client';
import { prisma } from './db';
import { credentialMember } from './credential-login';
import { consumeCandidatePasswordAttempt } from './login-attempts';

export function splitMemberText(value?: string | null) {
  return (value || '')
    .split(/[、,，;；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function teamMemberIdentity(
  candidate: { teamMembers: string | null; teamMemberStudentIds: string | null },
  studentId: string
) {
  const names = splitMemberText(candidate.teamMembers);
  const ids = splitMemberText(candidate.teamMemberStudentIds);
  const index = ids.findIndex((id) => id === studentId);
  if (index < 0) return null;
  return {
    memberStudentId: ids[index],
    memberName: names[index] || ''
  };
}

export interface CandidateVerifyInput {
  examId?: string;
  examCode: string;
  examNumber: string;
  password: string;
  studentId?: string;
  name?: string;
  school?: string;
  college?: string;
  teamName?: string;
}

type VerificationExam = Pick<Exam, 'id' | 'examCode' | 'contestType' | 'startAt' | 'latestStartAt' | 'endAt' | 'durationMinutes' | 'contestRule' | 'flexible'>;
export type CandidateLoginSubject = Pick<Candidate, 'id' | 'examId' | 'status' | 'startedAt' | 'lateStartAllowedAt'>;
export type CandidateVerifyResult = { ok: false; error: string; candidate?: never; memberIdentity?: never; loginContext?: never } | {
  ok: true;
  error?: never;
  candidate: {
    id: string;
    name: string | null;
    studentId: string | null;
    examNumber: string;
    school: string | null;
    college: string | null;
    teamName: string | null;
  };
  memberIdentity: { memberStudentId: string; memberName: string } | null;
  loginContext: { exam: VerificationExam; subject: CandidateLoginSubject };
};

export async function matchCandidateCredentials(exam: Pick<Exam, 'id' | 'contestType'>, input: Pick<CandidateVerifyInput, 'examNumber' | 'password' | 'name'>) {
  const candidates = await prisma.candidate.findMany({ where: { examId: exam.id, examNumber: input.examNumber }, select: {
    id: true, examId: true, status: true, startedAt: true, lateStartAllowedAt: true, loginIp: true,
    password: true, name: true, studentId: true, examNumber: true, school: true, college: true, teamName: true,
    teamMembers: true, teamMemberStudentIds: true,
  } });
  await consumeCandidatePasswordAttempt(candidates.map(candidate => candidate.id));
  const matches = candidates.filter(candidate => candidate.password === input.password)
    .map(candidate => ({ candidate, member: credentialMember(candidate, (input.name || '').trim(), exam.contestType === 'TEAM') }))
    .filter(match => match.member);
  return matches.length === 1 ? matches[0] : null;
}

/** Validate the three login fields; member metadata comes from the registered candidate. */
export async function verifyCandidateIdentity(input: CandidateVerifyInput, knownExam?: VerificationExam): Promise<CandidateVerifyResult> {
  if (!/^\d{10}$/.test(input.examCode || '')) return { ok: false, error: '请输入 10 位考试编号' };
  const exam = knownExam?.examCode === input.examCode ? knownExam : await prisma.exam.findUnique({ where: { examCode: input.examCode }, select: {
    id: true, examCode: true, contestType: true, startAt: true, latestStartAt: true, endAt: true, durationMinutes: true, contestRule: true, flexible: true,
  } });
  if (!exam) return { ok: false, error: '考试编号不存在' };
  if (input.examId && input.examId !== exam.id) return { ok: false, error: '考试编号与所选考试不匹配' };

  const match = await matchCandidateCredentials(exam, input);
  if (!match) return { ok: false, error: '考试编号、考号或密码不匹配，请核对信息并联系监考老师' };
  const { candidate, member } = match;
  const memberIdentity = member?.memberStudentId ? { memberStudentId: member.memberStudentId, memberName: member.memberName } : null;

  return {
    ok: true,
    candidate: {
      id: candidate.id,
      name: candidate.name,
      studentId: candidate.studentId,
      examNumber: candidate.examNumber,
      school: candidate.school,
      college: candidate.college,
      teamName: candidate.teamName
    },
    memberIdentity,
    loginContext: { exam, subject: { id: candidate.id, examId: candidate.examId, status: candidate.status,
      startedAt: candidate.startedAt, lateStartAllowedAt: candidate.lateStartAllowedAt } },
  };
}
