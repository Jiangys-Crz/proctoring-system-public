import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { buildExamPaperArchive } from '@/lib/exam-paper-export';
import { fail, toErrorMessage } from '@/lib/http';
import { canManageExam } from '@/lib/permissions';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { holdAttachment } from '@/lib/attachment-admission';

export const runtime = 'nodejs';
export const maxDuration = 300;

const state = globalThis as typeof globalThis & { paperExportAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = state.paperExportAdmission ??= createRequestAdmission(1, 8, 5000);

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  let release: (() => void) | undefined;
  let archive: Awaited<ReturnType<typeof buildExamPaperArchive>> | undefined;
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await canManageExam(user, id))) return fail('无权导出该考试试卷', 403);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { endAt: true } });
    if (!exam) return fail('考试不存在', 404);
    if (+exam.endAt > Date.now()) return fail('考试结束后才可导出试卷', 403);
    release = await acquire(request.signal);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(285_000)]);
    archive = await buildExamPaperArchive(id, { signal });
    const response = new Response(archive.body, {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(archive.fileName)}`,
        'cache-control': 'no-store',
      },
    });
    const end = release;
    const dispose = archive.dispose;
    const streamed = holdAttachment(response, request.signal, () => {
      void dispose().catch(() => {}).finally(end);
    }, 90_000, 'idle');
    release = undefined;
    archive = undefined;
    return streamed;
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (isRequestAdmissionError(error)) {
      const response = fail('试卷导出正在排队，请稍后重试', 503);
      response.headers.set('Retry-After', '5');
      return response;
    }
    if (request.signal.aborted) return fail('试卷导出已取消', 408);
    if (error instanceof DOMException && error.name === 'TimeoutError') return fail('试卷导出超时，请稍后重试', 504);
    return fail(toErrorMessage(error), 500);
  } finally {
    if (archive) {
      await archive.body.cancel().catch(() => {});
      await archive.dispose().catch(() => {});
    }
    release?.();
  }
}
