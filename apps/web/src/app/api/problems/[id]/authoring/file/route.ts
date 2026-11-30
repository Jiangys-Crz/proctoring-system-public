import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { attachmentResponse } from '@/lib/attachment-response';
import { admittedAttachment } from '@/lib/attachment-admission';
import { prisma } from '@/lib/db';
import { fail, toErrorMessage } from '@/lib/http';
import { safeProblemFileName } from '@/lib/native-problem-config';
import { nativeProblemId, nativeProblemRevisionFile, NativeProblemError } from '@/lib/native-problems';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return admittedAttachment(request, async () => {
    try {
      await requireSuperAdmin(request);
      const { id } = await context.params;
      const { searchParams } = new URL(request.url);
      const scope = searchParams.get('scope');
      const name = searchParams.get('name');
      const revisionId = searchParams.get('revisionId');
      if (!name || (scope !== 'public' && scope !== 'testdata') || !safeProblemFileName(name, scope)) return fail('文件名无效', 400);
      const problem = await prisma.nativeProblem.findFirst({ where: { id: nativeProblemId(id), archivedAt: null }, select: { revisionId: true } });
      if (!problem?.revisionId) return fail('题目不存在', 404);
      if (revisionId !== problem.revisionId) return fail('题目已被修改，请刷新文件列表', 409);
      return attachmentResponse(await nativeProblemRevisionFile(problem.revisionId, scope, name, request.signal), name, true);
    } catch (error) {
      if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
      return fail(toErrorMessage(error), 500);
    }
  });
}
