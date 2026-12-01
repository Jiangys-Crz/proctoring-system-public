import { compareExamStart } from '@/lib/exam-list-order';
import { publicTestExamId } from '@/lib/public-test';
import { CreateExamSchema } from '@cwnupaa/proctor-shared';
import { prisma } from '@/lib/db';
import { AuthError, requireSuperAdmin, requireUser } from '@/lib/auth';
import { examAccessScope, monitorCandidateScope } from '@/lib/permissions';
import { saveExam } from '@/lib/exam-save';
import { ExamSettingsError } from '@/lib/exam-settings';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { publicDto } from '@/lib/public-dto';

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const [testExamId, candidateScope] = await Promise.all([publicTestExamId(), monitorCandidateScope(user)]);
    const view = new URL(request.url).searchParams.get('view');
    if (view === 'list' || view === 'monitor') {
      const exams = await prisma.exam.findMany({
        where: { id: { not: testExamId }, ...examAccessScope(user), ...(view === 'monitor' ? { endAt: { gt: new Date() } } : {}) },
        select: {
          id: true, examCode: true, name: true, platform: true, startAt: true, endAt: true, durationMinutes: true, contestRule: true,
          _count: { select: { candidates: { where: candidateScope }, administrators: { where: { userId: user.id } } } },
        },
        orderBy: { startAt: 'desc' },
      });
      const now = Date.now();
      return ok(exams.sort((a, b) => compareExamStart(a, b, now)).map(({ _count, ...exam }) => ({
        ...exam, canManage: user.role === 'SUPER_ADMIN' || _count.administrators > 0, _count: { candidates: _count.candidates },
      })));
    }
    const include = { _count: { select: { candidates: { where: candidateScope },
      loginRequests: { where: { candidate: candidateScope } }, alerts: { where: { candidate: candidateScope } }, problems: true } },
      problems: { select: { id: true } }, administrators: { select: { userId: true } } } as const;
    const exams = await prisma.exam.findMany({
      where: { id: { not: testExamId }, ...examAccessScope(user) },
      orderBy: { startAt: 'desc' }, include,
    });
    const now = Date.now();
    exams.sort((a, b) => compareExamStart(a, b, now));
    return ok(publicDto(exams.map(exam => {
      const canManage = user.role === 'SUPER_ADMIN' || exam.administrators.some(admin => admin.userId === user.id);
      if (canManage) return { ...exam, canManage };
      const { id, examCode, name, platform, startAt, latestStartAt, endAt, durationMinutes, contestType, contestRule, published, _count } = exam;
      return { id, examCode, name, platform, startAt, latestStartAt, endAt, durationMinutes, contestType, contestRule, published,
        _count: { ..._count, problems: 0 }, problems: [], canManage };
    })));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireSuperAdmin(request);
    const input = await parseBody(request, CreateExamSchema);
    const exam = await saveExam(input, user.id);
    if (exam.externalBoardEnabled) {
      const { requestExternalBoardPush } = await import('@/lib/external-board');
      requestExternalBoardPush(exam.id);
    }
    return ok(exam, { status: 201 });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof ExamSettingsError) return fail(error.message, 400);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
