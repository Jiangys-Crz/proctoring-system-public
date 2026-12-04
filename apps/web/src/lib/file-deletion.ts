import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { FileDeletionJob, Prisma } from '@prisma/client';
import { prisma } from './db';
import { deleteStoredObject, isLiveRecordingObjectPath } from './storage';
import { StorageSettingsSchema, type StorageSettings } from './settings';
import { canonicalMediaObjectKey, hasLegacyQaImageReference, referencedMediaObjects } from './media-object-references';
import { createRequestAdmission } from './request-admission';
import { desktopArtifactHasReferences, releaseDesktopArtifactQuota } from './desktop-release-quota';
import { examCleanupIdentifier, examStorageFiles } from './exam-file-sweep';
import { stopSessionLiveMedia, stopVoiceCallLiveMedia } from './session-live-media';
import { liveChannels } from './media-read-token';
import { withMediaSegmentWrite } from './media-segment-write';
import { removeLiveRecordingPath } from './media-recording-control';

export const objectHash = (key: string) => createHash('sha256').update(key).digest('hex');
export function deletionStorage(settings: StorageSettings): Prisma.InputJsonValue {
  return { ...settings, localUploadDir: path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir) };
}
export function fileDeletionId(kind: string, key: string, storage: Prisma.InputJsonValue) {
  const settings = StorageSettingsSchema.parse(storage);
  const destination = settings.provider === 'LOCAL' ? settings.localUploadDir : `${settings.s3.endpoint || ''}:${settings.s3.bucket}`;
  return objectHash(`${kind}:${settings.provider}:${destination}:${key}`);
}
export async function queueFileDeletion(tx: Prisma.TransactionClient, data: {
  kind: 'MEDIA' | 'INSTALLER' | 'ORPHAN_MEDIA'; examId?: string; objectPath: string; storage: Prisma.InputJsonValue;
  requestedById: string; notBefore?: Date;
}, reactivate = false) {
  const id = fileDeletionId(data.kind, data.objectPath, data.storage);
  const { notBefore, ...record } = data;
  await tx.fileDeletionJob.upsert({ where: { id }, create: { ...record, id, objectHash: objectHash(data.objectPath), nextAttemptAt: notBefore },
    update: reactivate ? { completedAt: null, claimUntil: null, lastError: null, nextAttemptAt: notBefore || new Date(), storage: data.storage } : {} });
}
export async function mediaHasReferences(db: Prisma.TransactionClient, value: string, settings?: StorageSettings) {
  const key = canonicalMediaObjectKey(value, settings) ?? value;
  if ((await referencedMediaObjects(db, [key], settings)).has(key)) return true;
  return key.startsWith('qa/') && await hasLegacyQaImageReference(db, key);
}

type ExamCleanupKind = 'EXAM_SWEEP' | 'EXAM_SESSION' | 'EXAM_VOICE';
export function examCleanupJob(kind: ExamCleanupKind, examId: string, target: string,
  storage: Prisma.InputJsonValue, requestedById: string, nextAttemptAt: Date) {
  const id = kind === 'EXAM_SWEEP' ? fileDeletionId(kind, target, storage) : objectHash(`${kind}:${examId}:${target}`);
  // Older workers see the same outbox during a rollout. An incompatible
  // envelope makes them retry the job rather than treating its ID as a file.
  const payload = { provider: 'EXAM_CLEANUP_V1', settings: storage };
  return { kind, id, examId, objectPath: target, objectHash: objectHash(target),
    storage: payload, requestedById, nextAttemptAt };
}

async function processExamCleanup(kind: ExamCleanupKind, examId: string, target: string, stored: Prisma.JsonValue, requestedById: string) {
  if (!examCleanupIdentifier.test(examId) || !examCleanupIdentifier.test(target)) throw new Error('考试清理目标无效');
  const payload = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored.settings : undefined;
  // A delayed retry must not touch a recreated record.
  if (await prisma.exam.count({ where: { id: examId } })) return;
  if (kind === 'EXAM_SESSION') {
    if (await prisma.clientSession.count({ where: { id: target } })) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.rechecked !== true) {
      await stopSessionLiveMedia([target]);
    }
    const spool = process.env.LIVE_RECORDING_DIR;
    if (spool && path.isAbsolute(spool)) {
      await Promise.all(liveChannels.map(async channel => {
        await removeLiveRecordingPath(target, channel);
        await rm(path.join(spool, 'live', `${target}_${channel}`), { recursive: true, force: true });
      }));
    }
    return;
  }
  if (kind === 'EXAM_VOICE') {
    if (!await prisma.voiceCall.count({ where: { id: target } })) await stopVoiceCallLiveMedia([target]);
    return;
  }
  if (target !== examId) throw new Error('考试清理目标无效');
  const settings = StorageSettingsSchema.parse(payload);
  const storage = deletionStorage(settings);
  const keys: string[] = [];
  async function enqueue() {
    const batch = keys.splice(0);
    const referred = await referencedMediaObjects(prisma, batch, settings);
    const rows = [];
    for (const key of batch) {
      if (referred.has(key) || key.startsWith('qa/') && await hasLegacyQaImageReference(prisma, key)) continue;
      const kind = 'ORPHAN_MEDIA';
      rows.push({ kind, id: fileDeletionId(kind, key, storage), examId, objectPath: key, objectHash: objectHash(key), storage, requestedById });
    }
    if (rows.length) {
      const created = await prisma.fileDeletionJob.createMany({ data: rows, skipDuplicates: true });
      if (created.count < rows.length) await prisma.fileDeletionJob.updateMany({
        where: { id: { in: rows.map(row => row.id) }, completedAt: { not: null } },
        data: { completedAt: null, claimUntil: null, nextAttemptAt: new Date(), lastError: null },
      });
    }
  }
  for await (const key of examStorageFiles(examId, settings)) {
    keys.push(key);
    if (keys.length === 100) await enqueue();
  }
  if (keys.length) await enqueue();
}

const state = globalThis as typeof globalThis & {
  deletionTimer?: ReturnType<typeof setInterval>;
  deletionBusy?: boolean;
  fileDeletionAdmission?: ReturnType<typeof createRequestAdmission>;
};
const acquireDeletion = state.fileDeletionAdmission ??= createRequestAdmission(6, 64, 2_000);

function retryDeletion(error: unknown, attempts: number) {
  return { claimUntil: null, lastError: (error instanceof Error ? error.message : '文件清理失败').slice(0, 2000),
    nextAttemptAt: new Date(Date.now() + Math.min(3600_000, 30_000 * 2 ** Math.min(attempts, 7))) };
}

async function claimDeletionJob(tx: Pick<Prisma.TransactionClient, 'fileDeletionJob'>, id: string, due: Date) {
  const now = new Date(), claimUntil = new Date(+now + 60_000);
  const claimed = await tx.fileDeletionJob.updateMany({
    where: { id, completedAt: null, nextAttemptAt: { lte: due }, OR: [{ claimUntil: null }, { claimUntil: { lt: now } }] },
    data: { claimUntil, attempts: { increment: 1 } },
  });
  return claimed.count ? claimUntil : null;
}

async function claimOrphanRecording(job: FileDeletionJob, due: Date) {
  // Audit jobs created without examId still have a canonical exam/candidate
  // prefix. Acquire the same exam lock as the recording publisher before
  // deciding that the immutable object has no catalogue references.
  const examId = job.objectPath.split('/')[0];
  return withMediaSegmentWrite(async tx => {
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
    const claimUntil = await claimDeletionJob(tx, job.id, due);
    if (!claimUntil) return null;
    if (!await mediaHasReferences(tx, job.objectPath, StorageSettingsSchema.parse(job.storage))) return claimUntil;
    await tx.fileDeletionJob.updateMany({ where: { id: job.id, claimUntil }, data: {
      completedAt: new Date(), claimUntil: null, lastError: null,
    } });
    return null;
  });
}

/** DB state and outbox commit together; physical deletion is idempotent and retried.
 * No filesystem operation occurs in a business transaction that might roll back.
 */
export async function processFileDeletions(filter: Prisma.FileDeletionJobWhereInput = {}, limit = 20) {
  const now = new Date();
  const jobs = await prisma.fileDeletionJob.findMany({ where: {
    AND: [filter, { completedAt: null, nextAttemptAt: { lte: now }, OR: [{ claimUntil: null }, { claimUntil: { lt: now } }] }]
  }, orderBy: { createdAt: 'asc' }, take: limit });
  for (let offset = 0; offset < jobs.length; offset += 6) {
    await Promise.all(jobs.slice(offset, offset + 6).map(async job => {
      const release = await acquireDeletion().catch(() => null);
      if (!release) return;
      try {
        const orphanRecording = job.kind === 'ORPHAN_MEDIA' && isLiveRecordingObjectPath(job.objectPath);
        let claimUntil: Date | null;
        try { claimUntil = orphanRecording ? await claimOrphanRecording(job, now) : await claimDeletionJob(prisma, job.id, now); }
        catch (error) {
          // A failed claim transaction rolled back. Back off this still-ready
          // job without resetting another worker's later claim.
          await prisma.fileDeletionJob.updateMany({ where: { id: job.id, completedAt: null, nextAttemptAt: { lte: now },
            OR: [{ claimUntil: null }, { claimUntil: { lt: now } }] },
            data: { ...retryDeletion(error, job.attempts), attempts: { increment: 1 } } });
          return;
        }
        if (!claimUntil) return;
        try {
          if (job.kind === 'EXAM_SWEEP' || job.kind === 'EXAM_SESSION' || job.kind === 'EXAM_VOICE') {
            if (!job.examId) throw new Error('考试清理目标无效');
            await processExamCleanup(job.kind, job.examId, job.objectPath, job.storage, job.requestedById);
          } else {
            const settings = StorageSettingsSchema.parse(job.storage);
            const referenced = !orphanRecording && (job.kind === 'INSTALLER' ? await desktopArtifactHasReferences(job.objectPath)
              : await mediaHasReferences(prisma, job.objectPath, settings));
            if (referenced && job.kind !== 'ORPHAN_MEDIA') throw new Error('文件仍被其他记录引用，等待后续清理');
            if (!referenced) {
              // S3 deletion has a 10s timeout. If the process stalled after
              // the reference check, allow a fresh claim to decide instead.
              if (orphanRecording && +claimUntil - Date.now() <= 15_000) return;
              await deleteStoredObject(job.objectPath, settings);
              if (job.kind === 'INSTALLER') await releaseDesktopArtifactQuota(job.objectPath);
            }
          }
          await prisma.fileDeletionJob.updateMany({ where: { id: job.id, claimUntil }, data: {
            completedAt: new Date(), claimUntil: null, lastError: null
          } });
        } catch (error) {
          await prisma.fileDeletionJob.updateMany({ where: { id: job.id, claimUntil }, data: retryDeletion(error, job.attempts) });
        }
      } finally { release(); }
    }));
  }
  return jobs.length;
}

export function startFileDeletionWorker() {
  if (state.deletionTimer) return;
  const run = async () => {
    if (state.deletionBusy) return;
    state.deletionBusy = true;
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && await processFileDeletions() === 20) { /* drain ready batches within the worker time budget */ }
    }
    catch (error) { console.error('File deletion worker failed', error); }
    finally { state.deletionBusy = false; }
  };
  state.deletionTimer = setInterval(() => void run(), 30_000);
  state.deletionTimer.unref();
  void run();
}
