import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireUser, requireSuperAdmin, AuthError } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { canAccessHydroProblem, canManageExam } from '@/lib/permissions';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { currentNativeProblem, lockNativeProblems, nativeProblemReference, nativeProblemDto, NativeProblemError, publicProblemConfig } from '@/lib/native-problems';
import { deleteNativeProblem } from '@/lib/native-problem-deletion';
import { allowedProblemLanguages, resolveJudgeLanguage } from '@/lib/exam-languages';
import { nativeJudgeLanguages } from '@/lib/native-judge';
import { triggerDeferredJudge } from '@/lib/deferred-judge';
import { problemLabel } from '@/lib/contest-rules';
import { parseSubmissionBody, readSubmissionAnswerFile, validateSubmissionAnswerFormat } from '@/lib/submission-answer-file';
import { UploadSecurityError } from '@/lib/upload-security';

const shared = globalThis as typeof globalThis & { problemSubmitAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.problemSubmitAdmission ??= createRequestAdmission(2, 64, 5000);
const Submit = z.object({ lang: z.string().trim().min(1).max(64), code: z.string().max(512 * 1024) });
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const examId = new URL(request.url).searchParams.get('examId');
    if (examId) {
      if (!await canManageExam(user, examId)) return fail('无权查看该考试题目', 403);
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
    const { input, file } = await parseSubmissionBody(request, Submit, ['lang']);
    const revision = await nativeProblemReference(id, 'submission');
    if (!revision) return fail('题目不存在', 404);
    const config = publicProblemConfig(revision.config);
    const languages = allowedProblemLanguages({ problemType: String(config.type || 'default'), languages: config.langs }, [], nativeJudgeLanguages);
    const lang = resolveJudgeLanguage(input.lang, languages);
    if (!lang) return fail('该题目不允许使用所选语言', 400);
    const answerFile = await readSubmissionAnswerFile(String(config.type || 'default'), input.code, file);
    if (config.type === 'submit_answer') validateSubmissionAnswerFormat(config, answerFile);
    const local = await prisma.$transaction(async tx => {
      await lockNativeProblems(tx, [id]);
      return tx.problemSubmission.create({ data: {
        id: `sub_${randomUUID()}`, problemId: id, userId: user.id, ownerKey: user.id,
        recordExamId: null, nativeRevisionId: revision.id, lang, code: input.code,
        ...(answerFile ? { answerFile: { create: answerFile } } : {}),
        status: 22, statusText: '已接收，等待测评', testCases: [], subtasks: {},
      } });
    });
    void triggerDeferredJudge();
    return ok({ ...local, ...(answerFile ? { answerFileName: answerFile.name } : {}), pid: Number(id), judgeAt: null }, { status: 201 });
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('题库试做服务繁忙，请稍后重试', 503);
      response.headers.set('Retry-After', '2');
      return response;
    }
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}

const DeleteProblem = z.object({ confirmProblemId: z.string().min(1).max(64) }).strict();

export async function DELETE(request: Request, context: Context) {
  try {
    const user = await requireSuperAdmin(request);
    const { id } = await context.params;
    const { confirmProblemId } = await parseBody(request, DeleteProblem, 1024);
    if (confirmProblemId !== id) return fail('请确认要删除的题目', 400);
    return ok(await deleteNativeProblem(user, id));
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
