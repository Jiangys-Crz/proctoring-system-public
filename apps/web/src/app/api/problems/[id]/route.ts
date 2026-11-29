import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireUser, requireSuperAdmin, AuthError } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { canAccessExam, canAccessHydroProblem } from '@/lib/permissions';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { currentNativeProblem, nativeProblemDto, nativeProblemId, publicProblemConfig } from '@/lib/native-problems';
import { allowedProblemLanguages, resolveJudgeLanguage } from '@/lib/exam-languages';
import { nativeJudgeLanguages } from '@/lib/native-judge';
import { triggerDeferredJudge } from '@/lib/deferred-judge';
import { problemLabel } from '@/lib/contest-rules';

const shared = globalThis as typeof globalThis & { problemSubmitAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.problemSubmitAdmission ??= createRequestAdmission(2, 64, 5000);
const Submit = z.object({ lang: z.string().trim().min(1).max(64), code: z.string().min(1).max(512 * 1024) });
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const examId = new URL(request.url).searchParams.get('examId');
    if (examId) {
      if (!await canAccessExam(user, examId)) return fail('无权查看该考试', 403);
      const problem = await prisma.examProblem.findFirst({ where: { examId, hydroProblemId: id } });
      if (!problem) return fail('考试中不存在该题目', 404);
      return ok({ id: problem.hydroProblemId, docId: problem.hydroProblemId, pid: problem.label || problemLabel(problem.order), title: problem.title,
        content: problem.content, html: problem.html, config: publicProblemConfig(problem.config), score: problem.score,
        files: problem.files, tags: [], difficulty: 0, sourceDeleted: problem.sourceDeleted });
    }
    if (!await canAccessHydroProblem(user, id)) return fail('无权查看该题目', 403);
    const loaded = await currentNativeProblem(id);
    return loaded ? ok(nativeProblemDto(loaded)) : fail('题目不存在', 404);
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request, context: Context) {
  let release: (() => void) | undefined;
  try {
    release = await acquire(request.signal);
    const user = await requireUser(request);
    const { id } = await context.params;
    if (!await canAccessHydroProblem(user, id)) return fail('无权提交该题目', 403);
    const input = await parseBody(request, Submit, 4 * 1024 * 1024);
    const loaded = await currentNativeProblem(id);
    if (!loaded) return fail('题目不存在', 404);
    const { config } = nativeProblemDto(loaded);
    const languages = allowedProblemLanguages({ problemType: String(config.type || 'default'), languages: config.langs }, [], nativeJudgeLanguages);
    const lang = resolveJudgeLanguage(input.lang, languages);
    if (!lang) return fail('该题目不允许使用所选语言', 400);
    const local = await prisma.problemSubmission.create({ data: {
      id: `sub_${randomUUID()}`, problemId: id, userId: user.id, ownerKey: user.id,
      recordExamId: null, nativeRevisionId: loaded.revision.id, lang, code: input.code,
      status: 22, statusText: '已接收，等待测评', testCases: [], subtasks: {},
    } });
    void triggerDeferredJudge();
    return ok({ ...local, pid: Number(id), judgeAt: null }, { status: 201 });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('题库试做服务繁忙，请稍后重试', 503);
      response.headers.set('Retry-After', '2');
      return response;
    }
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}

export async function DELETE(request: Request, context: Context) {
  try {
    await requireSuperAdmin(request);
    const { id } = await context.params;
    const archived = await prisma.nativeProblem.updateMany({ where: { id: nativeProblemId(id), archivedAt: null }, data: { archivedAt: new Date() } });
    return archived.count ? ok({ id, archived: true }) : fail('题目不存在', 404);
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
