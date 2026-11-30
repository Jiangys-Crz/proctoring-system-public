import { isBrowserExam } from '@cwnupaa/proctor-shared';
import { lockNativeProblems, nativeExamProblem, NativeProblemError } from '@/lib/native-problems';
import { pruneDeletedProblemRevisions } from '@/lib/native-problem-deletion';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canAccessExam, canManageExam } from '@/lib/permissions';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';

const ImportProblemsSchema = z.object({
  problemIds: z.array(z.string().trim().min(1)).min(1).max(200),
  scorePercents: z.array(z.coerce.number().int().min(0).max(100000)).optional(),
});

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await canAccessExam(user, id))) return fail('无权查看该考试', 403);
    const problems = await prisma.examProblem.findMany({ where: { examId: id }, orderBy: { order: 'asc' } });
    return ok(problems);
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    if (!await canManageExam(user, id)) return fail('无权管理该考试的题目', 403);
    const input = await parseBody(request, ImportProblemsSchema);
    if (new Set(input.problemIds).size !== input.problemIds.length) throw new RequestParseError('同一道原题不能重复导入');
    const prepared = await Promise.all(input.problemIds.map(nativeExamProblem));
    const imported = await prisma.$transaction(async tx => {
      await lockNativeProblems(tx, input.problemIds);
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${id} FOR UPDATE`;
      if (!await canManageExam(user, id, tx)) throw new AuthError('无权管理该考试的题目', 403);
      const exam = await tx.exam.findUnique({ where: { id }, select: { id: true, platform: true } });
      if (!exam) throw new NativeProblemError('考试不存在', 404);
      if (isBrowserExam(exam.platform)) throw new NativeProblemError('浏览器考试的题目由答题平台管理', 409);
      const current = await tx.examProblem.findMany({ where: { examId: id } });
      let nextOrder = current.reduce((maximum, row) => Math.max(maximum, row.order), -1) + 1;
      const saved = [];
      const replacedRevisions: string[] = [];
      for (const [index, data] of prepared.entries()) {
        const row = current.find(row => row.hydroProblemId === data.hydroProblemId);
        const score = input.scorePercents?.[index] ?? row?.score ?? 100;
        if (row?.sourceDeleted) throw new RequestParseError('不能覆盖已删除原题的历史记录');
        if (row) {
          const hasSubmissions = await tx.contestSubmission.count({ where: { problemId: row.id } });
          const snapshot = hasSubmissions ? {} : { ...data, hydroDomain: row.hydroDomain };
          if (!hasSubmissions && row.nativeRevisionId && row.nativeRevisionId !== data.nativeRevisionId) replacedRevisions.push(row.nativeRevisionId);
          saved.push(await tx.examProblem.update({ where: { id: row.id }, data: { ...snapshot, score, scorePercent: score } }));
        } else {
          saved.push(await tx.examProblem.create({ data: { ...data, examId: id, order: nextOrder++, score, scorePercent: score } }));
        }
      }
      await pruneDeletedProblemRevisions(tx, replacedRevisions);
      await tx.exam.update({ where: { id }, data: { published: true } });
      return saved;
    }, { isolationLevel: 'ReadCommitted', timeout: 15000 });
    return ok(imported, { status: 201 });
  } catch (error) {
    if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
