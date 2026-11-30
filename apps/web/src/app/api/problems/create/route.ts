import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requireSuperAdmin, AuthError } from '@/lib/auth';
import { digest } from '@/lib/json-digest';
import { createAuthoredProblem, NativeProblemError, NATIVE_PROBLEM_DOMAIN } from '@/lib/native-problems';
import { compileProblemDraft, validateProblemDraft, type ProblemDraft } from '@/lib/problem-authoring';
import { acquireProblemAuthoring, AuthoringImagesSchema, authoringImageFiles } from '@/lib/problem-authoring-images';
import { JudgeAuthoringSchema, parseProblemAuthoringRequest } from '@/lib/problem-authoring-request';
import { isRequestAdmissionError } from '@/lib/request-admission';
import { UploadSecurityError } from '@/lib/upload-security';
import { fail, ok, options, RequestParseError, toErrorMessage } from '@/lib/http';

const Schema = z.object({
  requestId: z.string().uuid(), draft: z.unknown().optional(), images: AuthoringImagesSchema, judge: JudgeAuthoringSchema,
  title: z.string().trim().min(1).max(255).optional(), content: z.string().max(2 * 1024 * 1024).optional(),
});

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
    release = await acquireProblemAuthoring(request.signal);
    const { input, files, archiveConfig } = await parseProblemAuthoringRequest(request, Schema);
    if (input.draft !== undefined) {
      const issues = validateProblemDraft(input.draft);
      if (issues.length) return fail(issues[0].message, 400, { issues });
      if (Buffer.byteLength(JSON.stringify(input.draft)) > 6 * 1024 * 1024) return fail('题目及测试数据总量不能超过 6 MiB');
    }
    if (input.draft === undefined && !input.title && (input.images?.length || files.length || input.judge || input.content !== undefined)) {
      return fail('请随文件填写题目名称和内容');
    }
    const draft = input.draft as ProblemDraft | undefined;
    const archivedDraft = archiveConfig !== undefined && draft ? compileProblemDraft(draft) : undefined;
    const judge = archiveConfig !== undefined ? { ...input.judge, configYaml: archiveConfig } : input.judge;
    const key = createHash('sha256').update(JSON.stringify([user.id, input.requestId])).digest('hex');
    const images = await authoringImageFiles(input.images);
    const oldIntent = input.images?.length ? { draft: input.draft, images: [...input.images].sort((a, b) => a.name.localeCompare(b.name)) } : input.draft;
    const intent = files.length || judge || input.title || input.content !== undefined ? {
      title: input.title, content: input.content, previous: oldIntent, judge,
      files: files.map(file => { const { name, scope, content } = file; return {
        scope, name, hash: createHash('sha256').update(content).digest('hex'),
      }; }).sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name)),
    } : oldIntent;
    const result = await createAuthoredProblem(archivedDraft ? undefined : draft, key, intent === undefined ? undefined : digest(intent), undefined, images, {
      title: archivedDraft?.title.trim() ?? input.title, content: archivedDraft?.content ?? input.content, judge, files, signal: request.signal,
    });
    return ok({ ...result, complete: true, domain: NATIVE_PROBLEM_DOMAIN }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError || error instanceof UploadSecurityError) return fail(error.message, error.status);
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
