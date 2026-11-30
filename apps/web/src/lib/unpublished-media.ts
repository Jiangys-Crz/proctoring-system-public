import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { deletionStorage, fileDeletionId, objectHash } from './file-deletion';
import type { StorageSettings } from './settings';

export async function queueUnpublishedMedia(db: Pick<Prisma.TransactionClient, 'fileDeletionJob'>, paths: string[], settings: StorageSettings, examId: string | undefined, actor: string, reactivate = false) {
  if (!paths.length) return;
  const storage = deletionStorage(settings);
  const data = [...new Set(paths)].map(objectPath => ({
    id: fileDeletionId('ORPHAN_MEDIA', objectPath, storage), objectHash: objectHash(objectPath), kind: 'ORPHAN_MEDIA',
    examId, objectPath, storage, requestedById: actor,
  }));
  const created = await db.fileDeletionJob.createMany({ data, skipDuplicates: true });
  if (reactivate && created.count !== data.length) {
    await db.fileDeletionJob.updateMany({ where: { id: { in: data.map(job => job.id) }, completedAt: { not: null } },
      data: { completedAt: null, claimUntil: null, lastError: null, nextAttemptAt: new Date() } });
  }
}

/** The reference recheck also protects objects whose write committed before a connection failure. */
export function queueFailedMedia(paths: string[], settings: StorageSettings, examId: string | undefined, actor: string) {
  return queueUnpublishedMedia(prisma, paths, settings, examId, actor)
    .catch(() => console.error('Could not enqueue unpublished media for cleanup'));
}
