import { candidateLoginIpEnabled } from '@/lib/room-login-ip';
import { admittedLogin, settleReads } from '@/lib/request-admission';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { isPublicTestExam } from '@/lib/public-test';
import { createCandidateLoginRequest, loginRoomSelect } from '@/lib/candidate-login';
import { readCredentialTicket, signCredentialTicket } from '@/lib/credential-login';
import { matchCandidateCredentials } from '@/lib/candidate-verify';
import { LoginFlowError, requireRoomLoginMethod } from '@/lib/room-login-policy';
import { candidateLoginError, candidateStartDeadline } from '@/lib/contest-rules';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { assertLoginIp, desktopRequestIp } from '@/lib/login-ip';
import { UploadSecurityError } from '@/lib/upload-security';
import { restrictHydroBrowserAccount } from '@/lib/hydro-browser';

const Credentials = z.object({
  examCode: z.string().trim().regex(/^\d{10}$/), name: z.string().trim().max(191).default(''),
  examNumber: z.string().trim().min(1).max(191), password: z.string().min(1).max(200), pairCode: z.string().regex(/^\d{6}$/)
});
const Inspect = z.object({ credentialTicket: z.string().min(1).max(4096), action: z.literal('inspect') });
const Materials = z.object({
  credentialTicket: z.string().min(1).max(4096), miniProgramDeviceId: z.string().min(4),
  uploadTicket: z.string().min(1).max(128),
  identityPhotoPath: z.string().min(1), roomVideoPath: z.string().min(1)
});

async function ticketContext(value: string) {
  const ticket = readCredentialTicket(value);
  const [exam, pairing, candidate, room] = await settleReads([
    prisma.exam.findUnique({ where: { id: ticket.examId } }),
    prisma.pairingSession.findUnique({ where: { pairCode: ticket.pairCode } }),
    prisma.candidate.findUnique({ where: { id: ticket.candidateId }, select: {
      id: true, examId: true, examNumber: true, status: true, startedAt: true, lateStartAllowedAt: true,
    } }),
    prisma.examRoom.findFirst({ where: { examId: ticket.examId, candidates: { some: { candidateId: ticket.candidateId } } }, select: loginRoomSelect }),
  ]);
  if (!exam || !candidate || candidate.examId !== exam.id || !pairing || pairing.claimedAt || pairing.expiresAt <= new Date()) throw new LoginFlowError('第二机位登录已失效，请在电脑重新登录', 401);
  if (await isPublicTestExam(exam.id)) throw new LoginFlowError('请在浏览器填写测试账号，通过扫码或配对码登录', 403);
  const now = new Date();
  const timingError = candidateLoginError(exam, candidate.startedAt, now, false, candidate.lateStartAllowedAt);
  if (timingError) throw new LoginFlowError(timingError, 403);
  requireRoomLoginMethod(room, 'CREDENTIALS');
  return { ticket, exam, pairing, candidate, room: room! };
}

export async function POST(request: Request) {
  return admittedLogin(request, () => handlePost(request));
}

async function handlePost(request: Request) {
  try {
    const input = await parseBody(request, z.union([Inspect, Materials, Credentials]), 16 * 1024);
    if ('credentialTicket' in input) {
      const { ticket, exam, pairing, candidate, room } = await ticketContext(input.credentialTicket);
      if ('action' in input) return ok({
        pairCode: ticket.pairCode, name: ticket.memberName, studentId: ticket.memberStudentId, examNumber: candidate.examNumber,
        exam: { id: exam.id, examCode: exam.examCode, name: exam.name, startAt: exam.startAt, latestStartAt: candidateStartDeadline(exam, candidate.lateStartAllowedAt), endAt: exam.endAt, durationMinutes: exam.durationMinutes, contestType: exam.contestType, teamAccountMode: exam.teamAccountMode, requireMiniProgram: exam.requireMiniProgram, requireFrontCamera: exam.requireFrontCamera },
        requirements: { requireSecondCamera: room.requireSecondCamera, requireFrontCamera: room.requireFrontCamera, loginMode: room.loginMode }
      });
      return ok(await createCandidateLoginRequest({
        exam, pairing, candidate, knownRoom: room, method: 'CREDENTIALS', materials: input,
        memberIdentity: { memberName: ticket.memberName, memberStudentId: ticket.memberStudentId }, signal: request.signal
      }), { status: 201 });
    }
    const exam = await prisma.exam.findUnique({ where: { examCode: input.examCode } });
    if (!exam) throw new LoginFlowError('考试编号、考号或密码错误', 401);
    if (await isPublicTestExam(exam.id)) throw new LoginFlowError('请在浏览器填写测试账号，通过扫码或配对码登录', 403);
    const match = await matchCandidateCredentials(exam, input);
    if (!match) throw new LoginFlowError('考试编号、考号或密码不匹配，请核对信息并联系监考老师', 401);
    const { candidate, member } = match;
    const [pairing, room] = await settleReads([
      prisma.pairingSession.findUnique({ where: { pairCode: input.pairCode } }),
      prisma.examRoom.findFirst({ where: { examId: exam.id, candidates: { some: { candidateId: candidate.id } } }, select: loginRoomSelect }),
    ]);
    requireRoomLoginMethod(room, 'CREDENTIALS');
    const now = new Date();
    const timingError = candidateLoginError(exam, candidate.startedAt, now, false, candidate.lateStartAllowedAt);
    if (timingError) throw new LoginFlowError(timingError, 403);
    if (!pairing) throw new LoginFlowError('登录配对已使用或过期，请重新提交登录');
    // Check the submitting desktop's IP here. The transaction separately
    // checks the IP captured when the pairing was created before binding it.
    assertLoginIp(await candidateLoginIpEnabled(prisma, exam.id, candidate.id), candidate.loginIp, desktopRequestIp(request));
    if (pairing.claimedAt && pairing.loginRequestId) {
      const completed = await prisma.loginRequest.findUnique({
        where: { id: pairing.loginRequestId },
        include: { clientSessions: { orderBy: { createdAt: 'desc' }, take: 1 } }
      });
      const existingSession = completed?.candidateId === candidate.id ? completed.clientSessions[0] : null;
      if (completed && completed.status !== 'REJECTED' && existingSession && !existingSession.revokedAt && existingSession.status !== 'FINISHED') {
        await restrictHydroBrowserAccount(exam, candidate);
        return ok({ requiresSecondCamera: false, id: completed.id, sessionId: existingSession.id });
      }
    }
    if (pairing.expiresAt <= now || pairing.claimedAt) throw new LoginFlowError('登录配对已使用或过期，请重新提交登录');
    if (!pairing.screenOk) throw new LoginFlowError('请先完成电脑屏幕检测');
    if (room!.requireSecondCamera) {
      const credentialTicket = signCredentialTicket({
        purpose: 'desktop-login-materials', pairCode: pairing.pairCode, examId: exam.id, candidateId: candidate.id,
        memberName: member!.memberName, memberStudentId: member!.memberStudentId,
        expiresAt: Math.min(pairing.expiresAt.getTime(), Date.now() + 5 * 60 * 1000)
      });
      return ok({ requiresSecondCamera: true, credentialTicket, expiresAt: pairing.expiresAt });
    }
    const result = await createCandidateLoginRequest({ exam, pairing, candidate, knownRoom: room!, memberIdentity: member, materials: {}, method: 'CREDENTIALS', signal: request.signal });
    return ok({ requiresSecondCamera: false, id: result.id, sessionId: result.sessionId }, { status: 201 });
  } catch (error) {
    if (error instanceof RequestParseError) return fail('请填写完整的考试编号、考号和密码，或重新扫码提交第二机位材料', 400);
    return fail(toErrorMessage(error), error instanceof LoginFlowError || error instanceof UploadSecurityError ? error.status : 500);
  }
}

export const OPTIONS = options;
