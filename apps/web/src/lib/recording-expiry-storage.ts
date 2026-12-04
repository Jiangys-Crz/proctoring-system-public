import type { Prisma } from '@prisma/client';
import { deletionStorage, fileDeletionId, objectHash } from './file-deletion';
import { canonicalMediaObjectKey, mediaObjectAliases } from './media-object-references';
import { getStorageSettings, type StorageSettings } from './settings';
import { prisma } from './db';
import { withMediaSegmentWrite } from './media-segment-write';

export async function expireFullRecordingArchives(now = new Date(), examId?: string) {
  const due = { ...(examId ? { examId } : {}), expiresAt: { lte: now } };
  const candidates = await prisma.fullRecordingArchive.findMany({
    where: due, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take: 100, select: { id: true, examId: true },
  });
  const groups = new Map<string, string[]>();
  for (const candidate of candidates) {
    const ids = groups.get(candidate.examId);
    if (ids) ids.push(candidate.id);
    else groups.set(candidate.examId, [candidate.id]);
  }
  let deleted = 0;
  for (const [owner, ids] of groups) {
    deleted += await withMediaSegmentWrite(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${owner} FOR UPDATE`;
      const where = { ...due, examId: owner, id: { in: ids } };
      const archives = await tx.fullRecordingArchive.findMany({ where, select: { objectPath: true } });
      if (!archives.length) return 0;
      await queueExpiredRecordingFiles(tx, owner, archives.map(row => row.objectPath), await getStorageSettings(tx));
      return (await tx.fullRecordingArchive.deleteMany({ where })).count;
    });
  }
  return deleted;
}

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
