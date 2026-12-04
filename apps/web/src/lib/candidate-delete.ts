import type { Prisma } from '@prisma/client';
import { AuthError } from './auth';

/** Removing a candidate also removes their submissions, discussions and monitoring history. */
export async function assertCandidateCanDelete(tx: Prisma.TransactionClient, examId: string, ids: string[]) {
  const used = await tx.candidate.findFirst({ where: { examId, id: { in: ids }, OR: [
    { submissions: { some: {} } }, { questions: { some: {} } }, { announcements: { some: {} } },
    { announcementReceipts: { some: {} } }, { sessions: { some: {} } }, { loginRequests: { some: {} } },
    { mediaSegments: { some: {} } }, { fullRecordingArchives: { some: {} } }, { printJobs: { some: {} } }, { cheatingRecords: { some: {} } }, { alerts: { some: {} } },
  ] }, select: { id: true } });
  const report = await tx.codeCheckSource.findFirst({ where: { candidateId: { in: ids }, job: { examId } }, select: { id: true } });
  if (used || report) throw new AuthError('考生已有考试记录，不能删除；请保留账号及历史资料', 409);
}
