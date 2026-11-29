import { prisma } from '@/lib/db';
import { browserContestUrl } from '@/lib/oj';
import { isBrowserExam } from '@cwnupaa/proctor-shared';
import { AuthError, requireUser } from '@/lib/auth';
import { canAccessCandidate } from '@/lib/permissions';
import { options, fail, ok, toErrorMessage } from '@/lib/http';

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(_request);
    const { id } = await context.params;
    const session = await prisma.clientSession.findUnique({
      where: { id },
      include: { exam: true }
    });
    if (!session) return fail('客户端会话不存在', 404);
    if (!(await canAccessCandidate(user, session.candidateId))) return fail('无权处理该考生', 403);
    if (!isBrowserExam(session.exam.platform)) return fail('本机考试无需重新登录外部系统', 400);
    const loginUrl = browserContestUrl(session.exam);
    const ticket = await prisma.oJLoginTicket.create({
      data: {
        examId: session.examId,
        candidateId: session.candidateId,
        sessionId: session.id,
        status: 'ISSUED',
        loginUrl,
        expiresAt: new Date(Date.now() + 2 * 60 * 1000)
      }
    });
    return ok(ticket);
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
