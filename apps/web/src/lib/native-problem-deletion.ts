import { Prisma, type User } from '@prisma/client';
import { prisma } from './db';
import { NativeProblemError, nativeProblemId } from './native-problems';
import { publicTestProblemId } from './public-test-config';

type LockedProblem = { id: number; revisionId: string | null; archivedAt: Date | null };

export function isProblemDeletionWriteConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError
    && (error.code === 'P2034' || (error.code === 'P2010' && String(error.meta?.code) === '1213'));
}

async function lockProblems(tx: Prisma.TransactionClient, ids: number[]) {
  return tx.$queryRaw<LockedProblem[]>`
    SELECT id, revisionId, archivedAt FROM NativeProblem
    WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

async function removeUnpinnedRevisions(tx: Prisma.TransactionClient, problemIds: number[], revisionIds?: string[]) {
  const selectRevisions = revisionIds ? Prisma.sql`AND revision.id IN (${Prisma.join(revisionIds)})` : Prisma.empty;
  const revisions = await tx.$queryRaw<{ id: string }[]>`
    SELECT revision.id FROM NativeProblemRevision revision
    WHERE revision.problemId IN (${Prisma.join(problemIds)}) ${selectRevisions}
      AND NOT EXISTS (SELECT 1 FROM ExamProblem snapshot WHERE snapshot.nativeRevisionId = revision.id)
      AND NOT EXISTS (
        SELECT 1 FROM ProblemSubmission submission INNER JOIN Exam exam
          ON exam.id = submission.recordExamId AND BINARY exam.id = BINARY submission.recordExamId
        WHERE submission.nativeRevisionId = revision.id
      )`;
  const batchSize = 200;
  for (let offset = 0; offset < revisions.length; offset += batchSize) {
    const ids = revisions.slice(offset, offset + batchSize).map(({ id }) => id);
    await tx.nativeProblemFile.deleteMany({ where: { revisionId: { in: ids } } });
    await tx.nativeProblemRevision.deleteMany({ where: { id: { in: ids } } });
  }
}

async function pruneEmptyProblems(tx: Prisma.TransactionClient, ids: number[]) {
  await tx.nativeProblem.deleteMany({ where: {
    id: { in: ids }, archivedAt: { not: null }, revisionId: null, revisions: { none: {} },
  } });
}

/** Prune revisions after their exam snapshots are removed in the caller's transaction. */
export async function pruneDeletedProblemRevisions(tx: Prisma.TransactionClient, revisionIds: readonly string[]) {
  if (!revisionIds.length) return;
  const ids = [...new Set(revisionIds)];
  const revisions = await tx.nativeProblemRevision.findMany({ where: { id: { in: ids } }, select: { problemId: true } });
  if (!revisions.length) return;
  // Wait for concurrent bank deletion before checking the marker. An ordinary
  // exam deletion must never prune a revision of a problem still in the bank.
  const locked = await lockProblems(tx, [...new Set(revisions.map(({ problemId }) => problemId))]);
  const deleted = locked.filter(problem => problem.archivedAt && problem.revisionId === null).map(problem => problem.id);
  if (!deleted.length) return;
  await removeUnpinnedRevisions(tx, deleted, ids);
  await pruneEmptyProblems(tx, deleted);
}

export async function deleteNativeProblem(user: Pick<User, 'role'>, id: string) {
  if (user.role !== 'SUPER_ADMIN') throw new NativeProblemError('无权删除题库题目', 403);
  const problemId = nativeProblemId(id);
  if (problemId < 1) throw new NativeProblemError('题目不存在', 404);
  async function commit() {
    return prisma.$transaction(async tx => {
      const [problem] = await lockProblems(tx, [problemId]);
      if (!problem) throw new NativeProblemError('题目不存在', 404);
      const testSource = publicTestProblemId();
      const testId = nativeProblemId(testSource);
      if (testId === problemId || (testId < 1 && await tx.nativeProblem.count({ where: { id: problemId, pid: testSource } }))) {
        throw new NativeProblemError('该题目用于系统体验考试，请先更换体验题目', 409);
      }

      // Remove trials linked to this bank problem. Some migrated rows store
      // a real exam ID and independently pin their judging revision.
      await tx.$executeRaw`
        DELETE submission FROM ProblemSubmission submission
        LEFT JOIN NativeProblemRevision revision ON revision.id = submission.nativeRevisionId
        LEFT JOIN Exam exam ON exam.id = submission.recordExamId AND BINARY exam.id = BINARY submission.recordExamId
        WHERE submission.problemId = ${id} AND BINARY submission.problemId = BINARY ${id}
          AND exam.id IS NULL AND (revision.id IS NULL OR revision.problemId = ${problemId})`;
      await removeUnpinnedRevisions(tx, [problemId]);
      if (await tx.nativeProblemRevision.count({ where: { problemId } })) {
        await tx.nativeProblem.update({ where: { id: problemId }, data: {
          archivedAt: problem.archivedAt ?? new Date(), revisionId: null,
          pid: null, title: '已删除题目', tags: [], difficulty: 0, requestKey: null, requestHash: null, legacyDomain: null,
        } });
      } else await tx.nativeProblem.delete({ where: { id: problemId } });
      return { id, deleted: true } as const;
    }, { isolationLevel: 'ReadCommitted', timeout: 90_000 });
  }

  for (let attempt = 0; ; attempt++) {
    try { return await commit(); }
    catch (error) {
      if (!isProblemDeletionWriteConflict(error) || attempt >= 2) throw error;
    }
  }
}
