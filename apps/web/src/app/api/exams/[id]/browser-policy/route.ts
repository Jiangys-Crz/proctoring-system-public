import { examBrowserPolicy, ExamBrowserPolicySchema, isBrowserExam } from '@cwnupaa/proctor-shared';
import { AuthError, requireUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { canManageExam } from '@/lib/permissions';

type Context = { params: Promise<{ id: string }> };

async function managedExam(request: Request, context: Context) {
  const user = await requireUser(request);
  const { id } = await context.params;
  if (!(await canManageExam(user, id))) throw new AuthError('无权配置该考试浏览器', 403);
  const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true, platform: true, browserPolicy: true } });
  if (!exam || !isBrowserExam(exam.platform)) throw new AuthError('该考试没有外部答题浏览器', 404);
  return exam;
}

function responseError(error: unknown) {
  if (error instanceof AuthError) return fail(error.message, error.status);
  if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
  return fail(toErrorMessage(error), 500);
}

export async function GET(request: Request, context: Context) {
  try {
    const exam = await managedExam(request, context);
    return ok(examBrowserPolicy(exam.browserPolicy), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return responseError(error); }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const exam = await managedExam(request, context);
    const policy = await parseBody(request, ExamBrowserPolicySchema, 480 * 1024);
    await prisma.exam.update({ where: { id: exam.id }, data: { browserPolicy: policy } });
    return ok(policy, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return responseError(error); }
}

export const OPTIONS = options;
