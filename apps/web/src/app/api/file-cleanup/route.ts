import { UploadSecurityError } from '@/lib/upload-security';
import { z } from 'zod';
import { AuthError, requireUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { assertReleaseRequestOrigin } from '@/lib/desktop-releases';
import { processFileDeletions } from '@/lib/file-deletion';
import { canManageExam, examManagementScope } from '@/lib/permissions';
import { fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import type { Prisma, User } from '@prisma/client';

async function scope(user: Pick<User, 'id' | 'role'>, kind: 'MEDIA' | 'INSTALLER', examId?: string): Promise<Prisma.FileDeletionJobWhereInput> {
  if (kind === 'INSTALLER' && user.role !== 'SUPER_ADMIN') throw new AuthError('需要超级管理员权限', 403);
  if (user.role === 'SUPER_ADMIN') return { kind, ...(examId ? { examId } : {}) };
  if (examId) {
    if (!await canManageExam(user, examId)) throw new AuthError('无权管理该考试的录像清理', 403);
    return { kind, examId };
  }
  const exams = await prisma.exam.findMany({ where: examManagementScope(user), select: { id: true } });
  return { kind, examId: { in: exams.map(e => e.id) } };
}
export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const query = new URL(request.url).searchParams;
    const kind = z.enum(['MEDIA', 'INSTALLER']).parse(query.get('kind'));
    const examId = z.string().min(1).max(191).optional().parse(query.get('examId') ?? undefined);
    const where = { AND: [await scope(user, kind, examId), { completedAt: null }] };
    const { _count } = await prisma.fileDeletionJob.aggregate({ where, _count: { _all: true, lastError: true } });
    return ok({ pending: _count._all, failed: _count.lastError });
  } catch (error) {
    if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    return fail('清理状态读取失败', 400);
  }
}
export async function POST(request: Request) {
  try {
    const user = await requireUser(request); assertReleaseRequestOrigin(request);
    const { kind, examId } = await parseBody(request, z.object({ kind: z.enum(['MEDIA', 'INSTALLER']), examId: z.string().min(1).max(191).optional() }).strict());
    const filter = await scope(user, kind, examId);
    await prisma.fileDeletionJob.updateMany({ where: { AND: [filter, { completedAt: null, OR: [{ claimUntil: null }, { claimUntil: { lt: new Date() } }] }] }, data: { nextAttemptAt: new Date() } });
    void processFileDeletions(filter, 5).catch(error => console.error('Manual file cleanup retry failed', error));
    return ok({ retryScheduled: true });
  } catch (error) {
    if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail('清理参数无效', 400);
    return fail(toErrorMessage(error), 500);
  }
}
