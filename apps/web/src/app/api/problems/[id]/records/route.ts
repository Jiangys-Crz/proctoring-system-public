import { problemSubmissionOwner } from '@/lib/problem-submission-owner';
import { requireSuperAdmin, AuthError } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { admittedProblemRecordRead } from '@/lib/problem-record-admission';
import { fail, ok, toErrorMessage } from '@/lib/http';

async function loadRecords(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireSuperAdmin();
    const { id } = await context.params;
    const owner = await problemSubmissionOwner(user);
    const query = { where: { problemId: id, ...owner }, orderBy: { createdAt: 'desc' as const }, take: 50 };
    if (new URL(request.url).searchParams.get('view') === 'list') {
      return ok(await prisma.problemSubmission.findMany({ ...query, select: {
        id: true, lang: true, status: true, statusText: true, score: true, passedTestCases: true,
        totalTestCases: true, createdAt: true, judgeAt: true,
      } }));
    }
    const records = await prisma.problemSubmission.findMany(query);
    return ok(records.map((record) => ({ ...record, createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString(), judgeAt: record.judgeAt?.toISOString() || null })));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return admittedProblemRecordRead(request, () => loadRecords(request, context));
}
