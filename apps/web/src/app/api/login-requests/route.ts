import type { Prisma } from '@prisma/client';
import { admittedLogin, settleReads } from '@/lib/request-admission';
import { publicTestExamId } from '@/lib/public-test';
import { LoginRequestCreateSchema } from '@cwnupaa/proctor-shared';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { getExamAccess, monitorCandidateScope, monitorRoomScope } from '@/lib/permissions';
import { verifyCandidateIdentity } from '@/lib/candidate-verify';
import { createCandidateLoginRequest } from '@/lib/candidate-login';
import { LoginFlowError } from '@/lib/room-login-policy';
import { UploadSecurityError } from '@/lib/upload-security';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { publicDto, PUBLIC_USER_SELECT } from '@/lib/public-dto';

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const { searchParams } = new URL(request.url);
    const examId = searchParams.get('examId') || undefined;
    const access = examId ? await getExamAccess(user, examId) : null;
    if (access && !access.accessible) return fail('无权查看该考试', 403);
    const candidateScope = await monitorCandidateScope(user, examId);
    const testExamId = await publicTestExamId();

    if (searchParams.get('view') === 'processed') {
      if (!examId) return fail('请选择考试', 400);
      if (examId === testExamId) return ok({ items: [], more: false });
      const roomId = searchParams.get('roomId');
      const before = searchParams.get('before');
      if ((roomId && !/^[A-Za-z0-9_-]{1,191}$/.test(roomId)) || (before && !/^[A-Za-z0-9_-]{1,191}$/.test(before))) return fail('登录请求筛选参数不正确', 400);
      const roomScope = !roomId ? {} : roomId === '__unassigned' ? { rooms: { none: {} } }
        : { rooms: { some: { room: { id: roomId, ...monitorRoomScope(user, examId) } } } };
      const where: Prisma.LoginRequestWhereInput = { examId, status: { in: ['APPROVED', 'REJECTED'] },
        candidate: { AND: [candidateScope, roomScope] } };
      const cursor = before ? await prisma.loginRequest.findFirst({ where: { ...where, id: before }, select: { id: true, createdAt: true } }) : null;
      if (before && !cursor) return ok({ items: [], more: false });
      const pageSize = 20;
      const rows = await prisma.loginRequest.findMany({
        where: { ...where, ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: pageSize + 1,
        select: { id: true, status: true, lateAdmission: true, createdAt: true, reviewedAt: true, reviewMode: true, reviewedByName: true,
          reviewedById: true, memberName: true, rejectReason: true,
          candidate: { select: { id: true, name: true, teamName: true, examNumber: true } },
          reviewedBy: { select: { realName: true, nickname: true, username: true, numberId: true } },
        },
      });
      return ok({ items: rows.slice(0, pageSize).map(({ reviewedById, reviewedBy, reviewedByName, ...row }) => ({
        ...row,
        reviewMode: row.reviewMode ?? (reviewedById ? 'MANUAL' : row.status === 'APPROVED' && row.reviewedAt && row.reviewedAt <= row.createdAt ? 'AUTO' : null),
        reviewer: reviewedByName || reviewedBy?.realName || reviewedBy?.nickname || reviewedBy?.username || reviewedBy?.numberId || null,
      })), more: rows.length > pageSize });
    }

    const loginRequests = await prisma.loginRequest.findMany({
      where: {
        AND: [{ examId }, { examId: { not: testExamId } }],
        candidate: candidateScope,
      },
      include: { candidate: true, exam: { select: { id: true, examCode: true, name: true } }, reviewedBy: { select: PUBLIC_USER_SELECT } },
      orderBy: { createdAt: 'desc' },
      take: 100
    });
    return ok(publicDto(loginRequests));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request) {
  return admittedLogin(request, () => handlePost(request));
}

async function handlePost(request: Request) {
  try {
    const input = await parseBody(request, LoginRequestCreateSchema, 16 * 1024);
    const now = new Date();
    const [exam, pairing] = await settleReads([
      prisma.exam.findUnique({ where: { examCode: input.examCode } }),
      prisma.pairingSession.findUnique({ where: { pairCode: input.pairCode } })
    ]);
    if (!exam) return fail('考试编号不存在', 404);
    if (exam.id === await publicTestExamId()) return fail('请通过浏览器扫码或配对码直接登录', 403);
    if (input.examId && input.examId !== exam.id) return fail('考试编号与所选考试不匹配', 400);
    if (!pairing || pairing.expiresAt < now) return fail('电脑客户端二维码已过期，请刷新后重试', 400);
    if (!pairing.screenOk) return fail('电脑端屏幕采集未通过，请先在电脑客户端完成屏幕检测', 400);
    const result = await verifyCandidateIdentity({ ...input, examId: exam.id }, exam);
    if (!result.ok) return fail(result.error || '信息不匹配', 400);
    const memberIdentity = result.memberIdentity || {
      memberStudentId: result.candidate.studentId || null, memberName: result.candidate.name || null,
    };

    const loginRequest = await createCandidateLoginRequest({
      exam, pairing, candidate: result.loginContext.subject, memberIdentity, materials: input, method: 'SECOND_CAMERA_QR', now, signal: request.signal
    });
    return ok(loginRequest, { status: 201 });
  } catch (error) {
    if (error instanceof LoginFlowError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
