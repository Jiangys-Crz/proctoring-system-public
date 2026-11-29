import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requireSuperAdmin, AuthError } from '@/lib/auth';
import { digest } from '@/lib/json-digest';
import { createAuthoredProblem, NativeProblemError, NATIVE_PROBLEM_DOMAIN } from '@/lib/native-problems';
import { validateProblemDraft, type ProblemDraft } from '@/lib/problem-authoring';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';

const Schema = z.object({ requestId: z.string().uuid(), draft: z.unknown().optional() });
const shared = globalThis as typeof globalThis & { problemCreateAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.problemCreateAdmission ??= createRequestAdmission(2, 4, 3000);

export async function GET() {
  try {
    await requireSuperAdmin();
    return ok({ domain: NATIVE_PROBLEM_DOMAIN }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const user = await requireSuperAdmin(request);
    release = await acquire(request.signal);
    const input = await parseBody(request, Schema, 8 * 1024 * 1024);
    if (input.draft !== undefined) {
      const issues = validateProblemDraft(input.draft);
      if (issues.length) return fail(issues[0].message, 400, { issues });
      if (Buffer.byteLength(JSON.stringify(input.draft)) > 6 * 1024 * 1024) return fail('题目及测试数据总量不能超过 6 MiB');
    }
    const key = createHash('sha256').update(JSON.stringify([user.id, input.requestId])).digest('hex');
    const result = await createAuthoredProblem(input.draft as ProblemDraft | undefined, key, input.draft === undefined ? undefined : digest(input.draft));
    return ok({ ...result, complete: true, domain: NATIVE_PROBLEM_DOMAIN }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('题目保存服务繁忙，请保留内容稍后重试', 503);
      response.headers.set('Retry-After', '2');
      return response;
    }
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}
export const OPTIONS = options;
