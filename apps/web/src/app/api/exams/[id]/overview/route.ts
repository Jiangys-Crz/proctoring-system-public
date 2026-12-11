import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { calculateLeaderboards } from '@/lib/leaderboards';
import { canManageExam } from '@/lib/permissions';
import { fail, ok, options, toErrorMessage } from '@/lib/http';
import { flexibleExam, IGNORED_SUBMISSION_STATUS } from '@/lib/contest-rules';
import { admittedLeaderboardRead } from '@/lib/heavy-read-admission';

async function loadOverview(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const params = new URL(request.url).searchParams;
    const timePoint = params.get('timePoint');
    if (timePoint !== null && (!Number.isFinite(Number(timePoint)) || Number(timePoint) < 0 || Number(timePoint) > 8.64e15)) return fail('榜单时间无效', 400);
    const snapshot = new Date(timePoint === null ? Date.now() : Math.min(Date.now(), Number(timePoint)));
    const { id } = await context.params;
    if (!await canManageExam(user, id)) return fail('无权查看该考试的榜单', 403);
    const candidateScope = { examId: id };

    const problemList = {
      orderBy: { order: 'asc' },
      select: { id: true, order: true, label: true, sourceDeleted: true, hydroProblemId: true, title: true, problemType: true, hydroScore: true, scorePercent: true, score: true },
    } as const;
    const counts = { select: { candidates: { where: candidateScope }, submissions: { where: { candidate: candidateScope } } } } as const;
    const examFields = {
      id: true, examCode: true, name: true, platform: true, platformBaseUrl: true, platformContestId: true,
      rules: true, contestRule: true, contestType: true, startAt: true, latestStartAt: true, endAt: true,
      durationMinutes: true, flexible: true, problems: problemList, _count: counts,
    } as const;
    if (params.get('view') === 'summary') {
      const exam = await prisma.exam.findUnique({ where: { id }, select: examFields });
      if (!exam) return fail('考试不存在', 404);
      const { _count, ...fields } = exam;
      return ok({
        exam: { ...fields, flexible: flexibleExam(exam), participantCount: _count.candidates, submissionCount: _count.submissions },
        canManage: true, serverNow: new Date().toISOString()
      }, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    const data = await prisma.$transaction(async tx => {
      const exam = await tx.exam.findUnique({
        where: { id },
        select: {
          ...examFields, scoreboardFrozenAt: true,
          candidates: {
            where: candidateScope,
            orderBy: [{ seatNo: 'asc' }, { examNumber: 'asc' }],
            select: { id: true, examNumber: true, name: true, teamName: true, groupName: true, ranked: true, school: true, college: true, advisor: true, gender: true, teamMembers: true, memberOrder: true, isTeamLeader: true }
          }
        }
      });
      if (!exam) return null;

      // scoreRows applies this same window and sorts by time and binary ID.
      // Keep later results out of historical snapshots before transferring them.
      const submissions = snapshot < exam.startAt ? [] : await tx.contestSubmission.findMany({
        where: { examId: id, candidate: candidateScope, status: { not: IGNORED_SUBMISSION_STATUS },
          createdAt: { gte: exam.startAt, lt: exam.endAt, lte: snapshot } },
        select: { id: true, candidateId: true, problemId: true, status: true, score: true, manualScore: true, createdAt: true }
      });
      return { exam, submissions };
    }, { isolationLevel: 'RepeatableRead', maxWait: 3000, timeout: 15_000 });
    if (!data) return fail('考试不存在', 404);
    const { exam, submissions } = data;

    const leaderboard = calculateLeaderboards(
      exam,
      exam.problems,
      exam.candidates.map(candidate => ({ ...candidate, historyCandidateId: candidate.id })),
      submissions,
      snapshot,
      true
    );

    return ok({
      exam: {
        id: exam.id,
        examCode: exam.examCode,
        name: exam.name,
        platform: exam.platform,
        platformBaseUrl: exam.platformBaseUrl,
        platformContestId: exam.platformContestId,
        rules: exam.rules,
        contestRule: exam.contestRule,
        contestType: exam.contestType,
        startAt: exam.startAt,
        latestStartAt: exam.latestStartAt,
        endAt: exam.endAt,
        durationMinutes: exam.durationMinutes,
        flexible: flexibleExam(exam),
        problems: exam.problems,
        participantCount: exam._count.candidates,
        submissionCount: exam._count.submissions
      },
      leaderboard,
      canManage: true,
      serverNow: new Date().toISOString()
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (new URL(request.url).searchParams.get('view') === 'summary') return loadOverview(request, context);
  return admittedLeaderboardRead(request, () => loadOverview(request, context));
}
