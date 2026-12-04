import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from './db';
import { deletionStorage, fileDeletionId, objectHash } from './file-deletion';
import { getStorageSettings, type StorageSettings } from './settings';
import { withS3Client } from './s3-client-pool';
import { canonicalMediaObjectKey, hasLegacyQaImageReference, referencedMediaObjects } from './media-object-references';
import { isFullRecordingArchivePath } from './storage';

const day = 24 * 60 * 60_000;
const id = '[A-Za-z0-9_-]{1,128}';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const dated = `[0-9]{10,16}-${uuid}-`;
const candidateRoot = `${id}/${id}`;
const stableFrame = new RegExp(`^${candidateRoot}/live/(?:${id}/[0-9a-f]{32}/)?live-(?:DESKTOP_SCREEN|DESKTOP_CAMERA|MOBILE_CAMERA)\\.(?:jpe?g|webp)$`, 'i');
const snapshot = new RegExp(`^${candidateRoot}/live/${id}/[0-9a-f]{32}/${dated}live-(?:DESKTOP_SCREEN|DESKTOP_CAMERA|MOBILE_CAMERA)\\.webp$`);
const material = new RegExp(`^${candidateRoot}/media_[a-f0-9]{64}-[a-f0-9]{32}\\.(?:mp4|webm|jpg)$`);
const stream = new RegExp(`^${candidateRoot}/stream_[a-f0-9]{64}\\.mp4$`);
const qa = new RegExp(`^qa/${candidateRoot}/(?:${uuid}|${dated}question-image)\\.webp$`);
const voice = new RegExp(`^${candidateRoot}/voice/${dated}voice-(?:admin|miniprogram)-[^/]+$`);
const screen = new RegExp(`^screen-control/${id}/${dated}image\\.webp$`);
const reaction = new RegExp(`^reactions/${id}/${id}/(?:capture|generation)-${uuid}/(?:camera|desktop|reaction|metadata)\\.(?:mp4|json)$`);
const reactionAsset = new RegExp(`^reactions/${id}/assets/[^/]+\\.(?:png|jpg|webp)$`);
const temp = new RegExp(`^(.+)\\.${uuid}\\.tmp$`);

type Item = { key: string; bytes: number; modifiedAt: Date };
type Candidate = Item & { reportOnly: boolean };
const inaccessible = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null; };

export function auditManagedMediaKey(key: string) {
  // These are app-generated object names. Legacy arbitrary or custom files
  // never become deletion tasks merely because their folder is an upload root.
  if (canonicalMediaObjectKey(key) !== key) return null;
  const atomic = temp.exec(key);
  if (atomic && auditManagedMediaKey(atomic[1])) return { minimumAge: day, reportOnly: false };
  if (stream.test(key) || isFullRecordingArchivePath(key)) return { minimumAge: 7 * day, reportOnly: false };
  if (material.test(key) || qa.test(key) || voice.test(key) || screen.test(key) || reaction.test(key) || snapshot.test(key)) return { minimumAge: day, reportOnly: false };
  // A stable key can still be reused by an old publisher or a matching logo.
  if (stableFrame.test(key) || reactionAsset.test(key)) return { minimumAge: day, reportOnly: true };
  return null;
}

async function* listLocal(root: string, prefix = '', depth = 0): AsyncGenerator<Item> {
  const directory = await opendir(path.join(root, prefix)).catch(inaccessible);
  if (!directory) return;
  for await (const entry of directory) {
    const key = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && depth < 5 && !entry.name.startsWith('.') && entry.name !== 'desktop-releases') {
      yield* listLocal(root, key, depth + 1);
    } else if (entry.isFile()) {
      if (!auditManagedMediaKey(key)) {
        yield { key, bytes: 0, modifiedAt: new Date(0) };
        continue;
      }
      const info = await lstat(path.join(root, key)).catch(inaccessible);
      if (info?.isFile()) yield { key, bytes: info.size, modifiedAt: info.mtime };
    }
  }
}

async function* listS3(settings: StorageSettings): AsyncGenerator<Item> {
  let cursor: string | undefined;
  do {
    const page = await withS3Client(settings, client => client.send(new ListObjectsV2Command({
      Bucket: settings.s3.bucket, ContinuationToken: cursor, MaxKeys: 500,
    }), { abortSignal: AbortSignal.timeout(30_000) }));
    for (const item of page.Contents ?? []) if (item.Key && item.LastModified && item.Size !== undefined) {
      yield { key: item.Key, bytes: item.Size, modifiedAt: item.LastModified };
    }
    cursor = page.NextContinuationToken;
  } while (cursor);
}

export async function auditStorageOrphans({ apply = false, now = new Date() }: { apply?: boolean; now?: Date } = {}) {
  const settings = await getStorageSettings();
  const storage = deletionStorage(settings);
  const items = settings.provider === 'LOCAL' ? listLocal(path.resolve(settings.localUploadDir)) : listS3(settings);
  const result = { scanned: 0, unmanaged: 0, candidateFiles: 0, candidateBytes: 0, reportOnly: 0, queued: 0, sample: [] as string[] };
  const batch: Candidate[] = [];

  async function checkBatch() {
    if (!batch.length) return;
    const found = await referencedMediaObjects(prisma, batch.map(file => file.key), settings);
    const jobs = [];
    for (const file of batch) {
      if (found.has(file.key) || (file.key.startsWith('qa/') && await hasLegacyQaImageReference(prisma, file.key))) continue;
      result.candidateFiles++;
      result.candidateBytes += file.bytes;
      if (result.sample.length < 50) result.sample.push(file.key);
      if (file.reportOnly) result.reportOnly++;
      else if (apply) jobs.push({
        id: fileDeletionId('ORPHAN_MEDIA', file.key, storage), kind: 'ORPHAN_MEDIA',
        objectPath: file.key, objectHash: objectHash(file.key), storage, requestedById: 'orphan-audit',
      });
    }
    if (jobs.length) result.queued += (await prisma.fileDeletionJob.createMany({ data: jobs, skipDuplicates: true })).count;
    batch.length = 0;
  }

  for await (const item of items) {
    result.scanned++;
    const policy = auditManagedMediaKey(item.key);
    if (!policy) { result.unmanaged++; continue; }
    if (+item.modifiedAt > +now - policy.minimumAge) continue;
    batch.push({ ...item, reportOnly: policy.reportOnly });
    if (batch.length === 100) await checkBatch();
  }
  await checkBatch();
  return result;
}
