import { randomUUID } from 'node:crypto';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, toErrorMessage } from '@/lib/http';
import { currentNativeProblem } from '@/lib/native-problems';
import { triggerDeferredJudge } from '@/lib/deferred-judge';

/** Rejudge recorded trials against the current problem revision. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireSuperAdmin(request);
    const { id } = await context.params;
    const loaded = await currentNativeProblem(id);
    if (!loaded) return fail('题目不存在', 404);
    const jobs = await prisma.problemSubmission.updateMany({
      where: { problemId: id },
      data: { nativeRevisionId: loaded.revision.id, hydroRecordId: null, judgeClaimedAt: null, judgeWriteToken: randomUUID(),
        status: 22, statusText: '已接收，等待重测', judgeAt: null, score: 0, time: 0, memory: 0,
        totalTestCases: 0, passedTestCases: 0, testCases: [], subtasks: {} },
    });
    if (jobs.count) void triggerDeferredJudge();
    return ok({ total: jobs.count, queued: jobs.count, completed: 0, failed: 0 }, { status: 202 });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}
