import { requireUser, AuthError } from '@/lib/auth';
import { fail, toErrorMessage } from '@/lib/http';
import { canAccessHydroProblem, canManageExam } from '@/lib/permissions';
import { attachmentResponse } from '@/lib/attachment-response';
import { admittedAttachment } from '@/lib/attachment-admission';
import { prisma } from '@/lib/db';
import { nativeProblemReference, nativeProblemFile, NativeProblemError } from '@/lib/native-problems';

async function getFile(request: Request, context: { params: Promise<{ id: string; name: string[] }> }) {
  try {
    const user = await requireUser();
    const { id, name } = await context.params;
    const url = new URL(request.url);
    const fileName = name.length === 1 ? name[0] : '';
    if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0')) return fail('文件名无效', 400);
    const examId = url.searchParams.get('examId');
    let revisionId: string | undefined | null;
    if (examId) {
      if (!await canManageExam(user, examId)) return fail('无权查看该考试附件', 403);
      const problem = await prisma.examProblem.findFirst({ where: { examId, hydroProblemId: id }, select: { nativeRevisionId: true } });
      revisionId = problem?.nativeRevisionId;
    } else {
      if (!await canAccessHydroProblem(user, id)) return fail('无权查看该题目文件', 403);
      revisionId = (await nativeProblemReference(id, 'attachment'))?.id;
    }
    if (!revisionId) return fail('题目附件不存在', 404);
    return attachmentResponse(await nativeProblemFile(revisionId, fileName, request.signal), fileName, url.searchParams.get('download') === '1');
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function GET(request: Request, context: { params: Promise<{ id: string; name: string[] }> }) {
  return admittedAttachment(request, () => getFile(request, context));
}
