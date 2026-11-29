import { z } from 'zod';
import { requireUser, AuthError } from '@/lib/auth';
import { canManageExam } from '@/lib/permissions';
import { nativeProblemSearch } from '@/lib/native-problems';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { acquireProblemSearchSlot, isRequestAdmissionError } from '@/lib/request-admission';

const SearchSchema = z.object({
  examId: z.string().optional(),
  query: z.string().max(1000).optional().default(''),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
});

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const user = await requireUser(request);
    release = await acquireProblemSearchSlot(request.signal);
    const input = await parseBody(request, SearchSchema, 16 * 1024);
    if (user.role !== 'SUPER_ADMIN' && (!input.examId || !await canManageExam(user, input.examId))) return fail('无权搜索考试题目', 403);
    const result = await nativeProblemSearch(input);
    return ok(result, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('题库查询繁忙，请稍后重试', 503);
      response.headers.set('Retry-After', '2');
      return response;
    }
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}

export const OPTIONS = options;
