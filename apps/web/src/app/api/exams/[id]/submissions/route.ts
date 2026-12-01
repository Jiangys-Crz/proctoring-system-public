import { queueContestRejudge } from '@/lib/contest-rejudge';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canManageExam } from '@/lib/permissions';
import { fail, ok, options, toErrorMessage } from '@/lib/http';
import { IGNORED_SUBMISSION_STATUS, scaledSubmissionScore } from '@/lib/contest-rules';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await canManageExam(user, id))) return fail('无权查看该考试的递交记录', 403);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true, contestRule: true } });
    if (!exam) return fail('考试不存在', 404);

    const params = new URL(request.url).searchParams;
    if (params.get('view') === 'page') {
      const timestamp = params.get('before');
      const beforeId = params.get('beforeId');
      const before = timestamp ? new Date(timestamp) : null;
      if ((timestamp !== null || beforeId !== null) && (!before || !Number.isFinite(+before) || !beforeId || beforeId.length > 191)) {
        return fail('提交记录分页位置无效', 400);
      }
      const pageSize = 50;
      const rows = await prisma.contestSubmission.findMany({
        where: { examId: id, ...(before && beforeId ? { OR: [
          { createdAt: { lt: before } }, { createdAt: before, id: { lt: beforeId } },
        ] } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: pageSize + 1,
        select: {
          id: true, lang: true, status: true, statusText: true, score: true, createdAt: true,
          passedTestCases: true, totalTestCases: true, candidate: { select: { examNumber: true, name: true, teamName: true } },
          problem: { select: { order: true, label: true, title: true, sourceDeleted: true, score: true, hydroScore: true } },
        },
      });
      const more = rows.length > pageSize;
      if (more) rows.pop();
      const last = rows.at(-1);
      return ok({
        rows: rows.map(row => ({ ...row, score: scaledSubmissionScore(exam.contestRule, row.score, row.problem.score, row.problem.hydroScore) })),
        next: more && last ? { before: last.createdAt, beforeId: last.id } : null,
      });
    }

    // Independent judge nodes write results asynchronously while the list reads local records.
    const submissions = await prisma.contestSubmission.findMany({
      where: { examId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        candidate: { select: { examNumber: true, name: true, teamName: true } },
        problem: { select: { order: true, label: true, sourceDeleted: true, hydroProblemId: true, title: true, problemType: true, hydroScore: true, scorePercent: true, score: true } }
      }
    });
    return ok(submissions.map(submission => ({
      ...submission,
      score: scaledSubmissionScore(exam.contestRule, submission.score, submission.problem.score, submission.problem.hydroScore)
    })));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(_request);
    const { id } = await context.params;
    if (!(await canManageExam(user, id))) return fail('无权重测该考试的递交记录', 403);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { platform: true } });
    if (!exam) return fail('考试不存在', 404);
    if (exam.platform !== 'HYDRO') return fail('请在浏览器考试的原站点发起重判', 409);
    const queued = await queueContestRejudge(id);
    return ok({ total: queued, queued, completed: 0, failed: 0, results: [] });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 502);
  }
}

export const OPTIONS = options;
