import { z } from 'zod';
import { requireContestSession } from '@/lib/client-contest';
import { prisma } from '@/lib/db';
import { options, fail, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { canReadContestAttachments } from '@/lib/contest-attachment-policy';
import { fetchStatementDownload } from '@/lib/statement-download';
import { attachmentResponse } from '@/lib/attachment-response';
import { admittedAttachment } from '@/lib/attachment-admission';
import { NativeProblemError, nativeProblemFile } from '@/lib/native-problems';

const FileSchema = z.object({
  sessionId: z.string().min(1),
  type: z.literal('public'),
  name: z.string().min(1).max(255),
  problemId: z.string().min(1).max(100),
  url: z.string().url().max(4096).optional(),
});

async function postFile(request: Request) {
  try {
    const input = await parseBody(request, FileSchema, 65536);
    const authorized = await requireContestSession(request, input.sessionId, true);
    if (!authorized.ok) return fail(authorized.message, authorized.status);
    if (!canReadContestAttachments(authorized.session)) return fail('请在考试开始后查看题目附件', 403);
    const problem = await prisma.examProblem.findFirst({
      where: { examId: authorized.session.exam.id, hydroProblemId: input.problemId },
      select: { hydroProblemId: true, nativeRevisionId: true, content: true, files: true },
    });
    if (!problem || problem.hydroProblemId !== input.problemId) return fail('题目文件不存在', 404);
    if (input.url) {
      const base = authorized.session.exam.platformBaseUrl || process.env.APP_BASE_URL;
      if (!base) return fail('题目下载地址无效', 400);
      const response = await fetchStatementDownload(problem.content, input.url, base, request.signal);
      return attachmentResponse(response, input.name, true);
    }
    if (!problem.nativeRevisionId) return fail('题目附件不存在', 404);
    const file = await nativeProblemFile(problem.nativeRevisionId, input.name);
    return attachmentResponse(file, input.name);
  } catch (error) {
    if (error instanceof NativeProblemError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 502);
  }
}

export const OPTIONS = options;
export async function POST(request: Request) { return admittedAttachment(request, () => postFile(request)); }
