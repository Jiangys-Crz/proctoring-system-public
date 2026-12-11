import { queueContestRejudge } from '@/lib/contest-rejudge';
import type { Prisma } from '@prisma/client';
import { normalizeParticipationGroup } from '@cwnupaa/proctor-shared/leaderboard';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canManageExam } from '@/lib/permissions';
import { fail, ok, options, toErrorMessage } from '@/lib/http';
import { scaledSubmissionScore } from '@/lib/contest-rules';
import { submissionVerdictOptions } from '@/lib/submission-verdicts';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await canManageExam(user, id))) return fail('无权查看该考试的递交记录', 403);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true, contestRule: true, contestType: true, startAt: true, endAt: true } });
    if (!exam) return fail('考试不存在', 404);

    const params = new URL(request.url).searchParams;
    if (params.get('view') === 'page') {
      const query = (params.get('q') ?? '').trim();
      const problemId = (params.get('problemId') ?? '').trim();
      if (query.length > 200 || problemId.length > 191) return fail('提交记录筛选条件过长', 400);
      const status = params.get('status');
      const verdict = status ? submissionVerdictOptions.find(option => option.value === status) : undefined;
      if (status && !verdict) return fail('判题结果筛选条件无效', 400);
      // Prisma implements contains with SQL LIKE. Treat wildcard characters in a name or student ID literally.
      const contains = query.replace(/[\\%_]/g, '\\$&');
      const timestamp = params.get('before');
      const beforeId = params.get('beforeId');
      const before = timestamp ? new Date(timestamp) : null;
      if ((timestamp !== null || beforeId !== null) && (!before || !Number.isFinite(+before) || !beforeId || beforeId.length > 191)) {
        return fail('提交记录分页位置无效', 400);
      }
      const candidateId = params.get('candidateId');
      const scope = params.get('scope');
      const timePoint = params.get('timePoint');
      const history: Prisma.ContestSubmissionWhereInput = {};
      if (candidateId !== null || scope !== null || timePoint !== null) {
        if (!candidateId || candidateId.length > 191 || !problemId || (scope !== 'personal' && scope !== 'team')) {
          return fail('榜单提交历史筛选无效', 400);
        }
        if (timePoint !== null && (!/^\d+$/.test(timePoint) || !Number.isSafeInteger(Number(timePoint)) || Number(timePoint) > 8.64e15)) {
          return fail('榜单时间无效', 400);
        }
        const snapshot = new Date(Math.min(Date.now(), Number(timePoint ?? Date.now())));
        history.createdAt = { gte: exam.startAt, lt: exam.endAt, lte: snapshot };
        history.candidateId = candidateId;
        if (scope === 'team') {
          if (exam.contestType !== 'TEAM' && exam.contestRule !== 'GPLT') return fail('该考试没有团队榜单', 400);
          const anchor = await prisma.candidate.findFirst({ where: { id: candidateId, examId: id }, select: { teamName: true, groupName: true } });
          if (!anchor) return fail('考生不存在', 404);
          if (anchor.teamName) {
            // MySQL may fold case and accents. The board groups exact team names in JavaScript.
            const members = await prisma.candidate.findMany({ where: { examId: id, teamName: anchor.teamName }, select: { id: true, teamName: true, groupName: true } });
            const group = (name: string | null) => normalizeParticipationGroup(exam.contestRule, name) || '未分组';
            history.candidateId = { in: members.filter(member => member.teamName === anchor.teamName
              && (exam.contestRule !== 'GPLT' || group(member.groupName) === group(anchor.groupName))).map(member => member.id) };
          }
        }
      }
      const pageSize = 50;
      const rows = await prisma.contestSubmission.findMany({
        where: {
          examId: id,
          ...history,
          ...(problemId ? { problemId } : {}),
          ...(verdict ? { status: { in: verdict.statuses } } : {}),
          ...(query ? { candidate: { examId: id, OR: [
            { name: { contains } }, { studentId: { contains } },
            { teamMembers: { contains } }, { teamMemberStudentIds: { contains } },
          ] } } : {}),
          ...(before && beforeId ? { OR: [
            { createdAt: { lt: before } }, { createdAt: before, id: { lt: beforeId } },
          ] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: pageSize + 1,
        select: {
          id: true, lang: true, status: true, statusText: true, score: true, createdAt: true,
          passedTestCases: true, totalTestCases: true, candidate: { select: { examNumber: true, name: true, studentId: true, teamName: true } },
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
