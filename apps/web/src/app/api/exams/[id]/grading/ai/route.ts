import { z } from 'zod';
import { getAiGradingSettings } from '@/lib/ai-grading-settings';
import { AiGradingError, MAX_GRADING_INPUT_BYTES, suggestGrade } from '@/lib/ai-grading-suggestion';
import { AuthError, requireUser } from '@/lib/auth';
import { requireGradingEnded } from '@/lib/contest-grading-write';
import { IGNORED_SUBMISSION_STATUS } from '@/lib/contest-rules';
import { prisma } from '@/lib/db';
import { fail, ok, parseBody, RequestParseError } from '@/lib/http';
import { canManageExam } from '@/lib/permissions';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { consumeRateLimit, UploadSecurityError } from '@/lib/upload-security';

const input = z.strictObject({ submissionId: z.string().min(1).max(191) });
const shared = globalThis as typeof globalThis & { gradingAiAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.gradingAiAdmission ??= createRequestAdmission(4, 0);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let release: (() => void) | undefined;
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    if (!(await canManageExam(user, id))) return fail('无权评阅该考试', 403);
    const { submissionId } = await parseBody(request, input, 2048);
    release = await acquire(request.signal);
    const material = await prisma.$transaction(async tx => {
      const exam = await tx.exam.findUnique({ where: { id }, select: { contestRule: true, startAt: true, endAt: true } });
      if (!exam) throw new AuthError('考试不存在', 404);
      if (exam.contestRule !== 'KS') throw new AuthError('只有 KS 赛制可以使用 AI 评分', 400);
      requireGradingEnded(exam);
      const submission = await tx.contestSubmission.findFirst({
        where: { id: submissionId, examId: id, status: { not: IGNORED_SUBMISSION_STATUS }, createdAt: { gte: exam.startAt, lt: exam.endAt } },
        select: { id: true, candidateId: true, problemId: true, lang: true, answerFile: { select: { submissionId: true } },
          problem: { select: { examId: true, problemType: true, title: true, score: true } } },
      });
      if (!submission || submission.problem.examId !== id) throw new AuthError('找不到该考试的有效提交', 404);
      if (submission.problem.problemType === 'objective') throw new AuthError('客观题不支持 AI 评分', 400);
      if (submission.answerFile) throw new AuthError('文件型答案需要人工评阅', 422);
      // Match the grading table's binary tie-break. Bound both LONGTEXT fields before reading them into Node.
      const limit = MAX_GRADING_INPUT_BYTES + 1;
      const [latest] = await tx.$queryRaw<Array<{ id: string; answer: string; statement: string }>>`
        SELECT s.id, LEFT(s.code, ${limit}) AS answer, LEFT(p.content, ${limit}) AS statement
        FROM ContestSubmission s JOIN ExamProblem p ON p.id = s.problemId AND p.examId = s.examId
        WHERE s.examId = ${id} AND s.problemId = ${submission.problemId} AND s.candidateId = ${submission.candidateId}
          AND s.status <> ${IGNORED_SUBMISSION_STATUS} AND s.createdAt >= ${exam.startAt} AND s.createdAt < ${exam.endAt}
        ORDER BY s.createdAt DESC, BINARY s.id DESC LIMIT 1`;
      if (latest?.id !== submission.id) throw new AuthError('提交已更新，请刷新评卷页', 409);
      return { title: submission.problem.title, statement: latest.statement, maximum: submission.problem.score,
        language: submission.lang, answer: latest.answer };
    }, { isolationLevel: 'RepeatableRead', timeout: 8000 });
    const settings = await getAiGradingSettings();
    if (!settings) return fail('请先在系统设置中配置 AI 评分服务', 409);
    await consumeRateLimit('ai-grade:' + user.id, 20);
    const result = await suggestGrade(settings, material, request.signal);
    return ok(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthError || error instanceof AiGradingError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400);
    if (isRequestAdmissionError(error)) return fail('AI 评分繁忙，请稍后重试', 429);
    return fail('AI 评分暂时不可用，请稍后重试', 500);
  } finally { release?.(); }
}
