import { problemSubmissionOwner } from '@/lib/problem-submission-owner';
import { requireSuperAdmin, AuthError } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { admittedProblemRecordRead } from '@/lib/problem-record-admission';
import { fail, ok, toErrorMessage } from '@/lib/http';

async function loadRecords(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireSuperAdmin();
    const { id } = await context.params;
    const owner = await problemSubmissionOwner(user);
    const records = await prisma.problemSubmission.findMany({
      where: { problemId: id, ...owner },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return ok(records.map((record) => ({ ...record, createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString(), judgeAt: record.judgeAt?.toISOString() || null })));
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return admittedProblemRecordRead(request, () => loadRecords(request, context));
}
