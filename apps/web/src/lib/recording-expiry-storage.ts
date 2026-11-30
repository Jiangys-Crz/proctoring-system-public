import type { Prisma } from '@prisma/client';
import { deletionStorage, fileDeletionId, objectHash } from './file-deletion';
import { canonicalMediaObjectKey, mediaObjectAliases } from './media-object-references';
import type { StorageSettings } from './settings';

export async function queueExpiredRecordingFiles(tx: Prisma.TransactionClient, examId: string, values: (string | null)[], settings: StorageSettings) {
  const keys = [...new Set(values.map(value => value && canonicalMediaObjectKey(value, settings)).filter((key): key is string => Boolean(key)))];
  if (!keys.length) return keys;
  const storage = deletionStorage(settings);
  const jobs = keys.map(objectPath => ({
    id: fileDeletionId('MEDIA', objectPath, storage), kind: 'MEDIA', examId, objectPath,
    objectHash: objectHash(objectPath), storage, requestedById: 'recording-retention',
  }));
  const created = await tx.fileDeletionJob.createMany({ data: jobs, skipDuplicates: true });
  if (created.count < jobs.length) {
    await tx.fileDeletionJob.updateMany({
      where: { id: { in: jobs.map(job => job.id) }, completedAt: { not: null } },
      data: { completedAt: null, claimUntil: null, lastError: null, nextAttemptAt: new Date(), storage },
    });
  }
  return keys;
}

/** Called under the exam lock, so removing metadata and creating cleanup jobs
 * cannot disagree after a retry. Alerts keep their business history. */
export async function expireRecordingSegments(
  tx: Prisma.TransactionClient, examId: string, segments: { id: string; objectPath: string }[],
  now: Date, settings: StorageSettings,
) {
  if (!segments.length) return 0;
  const rawPaths = segments.map(segment => segment.objectPath);
  const keys = await queueExpiredRecordingFiles(tx, examId, rawPaths, settings);
  const paths = [...new Set([...mediaObjectAliases(keys, settings).keys(), ...rawPaths])];
  await tx.alert.updateMany({ where: { examId, evidencePath: { in: paths } }, data: { evidencePath: null } });
  await tx.mediaSegment.updateMany({ where: { examId, id: { in: segments.map(segment => segment.id) } }, data: { deletedAt: now } });
  return segments.length;
}
