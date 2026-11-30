import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { deletionStorage, queueFileDeletion } from './file-deletion';
import { RequestParseError } from './http';
import { getStorageSettings, StorageSettingsSchema } from './settings';
import { storeBuffer } from './storage';
import { queueUnpublishedMedia } from './unpublished-media';

const DRAFT_TTL_MS = 24 * 60 * 60_000;
export const QA_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
const draftLink = /\/api\/qa-assets\/([a-f0-9-]{36})\?asset=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/gi;
const unavailableImage = () => new RequestParseError('答疑图片不可用或已过期，请重新添加图片');

type QaImageOwner = { examId: string; uploaderScope: string };

export function hasQaImageDraftLinks(content: string) { return content.search(draftLink) >= 0; }

export async function storeQaImageDraft(owner: QaImageOwner & { bucket: string }, image: { buffer: Buffer; contentType: string }, authorize: () => Promise<unknown>) {
  const id = randomUUID(), key = randomBytes(32).toString('base64url');
  const settings = await getStorageSettings();
  const prefix = `qa/${owner.examId}/${owner.bucket}`;
  const filename = `${id}.webp`;
  await prisma.qaImageAsset.create({ data: { id, examId: owner.examId, uploaderScope: owner.uploaderScope,
    objectPath: `${prefix}/${filename}`, accessKeyHash: hashKey(key), storage: deletionStorage(settings), expiresAt: new Date(Date.now() + DRAFT_TTL_MS) } });
  try {
    await storeBuffer(image.buffer, { filename, contentType: image.contentType, prefix, stableName: true, immutable: true }, settings);
    await authorize();
    const available = await prisma.qaImageAsset.updateMany({ where: { id, examId: owner.examId, deletedAt: null, expiresAt: { gt: new Date() } }, data: { availableAt: new Date() } });
    if (!available.count) throw unavailableImage();
  } catch (error) {
    try {
      const expired = await prisma.qaImageAsset.updateMany({ where: { id, attachedAt: null, deletedAt: null },
        data: { expiresAt: new Date() } });
      if (!expired.count) await queueUnpublishedMedia(prisma, [`${prefix}/${filename}`], settings, owner.examId, owner.uploaderScope, true);
    } catch { /* A surviving pending registry retains its original expiry. */ }
    throw error;
  }
  return `/api/qa-assets/${id}?asset=${key}`;
}

/** Adopt only assets this editor can attach, in the same transaction as its message. */
export async function attachQaImages(tx: Prisma.TransactionClient, owner: QaImageOwner, content: string) {
  const links = new Map<string, string>();
  for (const [, rawId, key] of content.matchAll(draftLink)) {
    const id = rawId.toLowerCase(), hash = hashKey(key);
    if (links.has(id) && links.get(id) !== hash) throw unavailableImage();
    links.set(id, hash);
  }
  if (!links.size) return;
  const now = new Date();
  const rows = await tx.qaImageAsset.findMany({ where: { id: { in: [...links.keys()] } }, select: {
    id: true, examId: true, uploaderScope: true, accessKeyHash: true, expiresAt: true, availableAt: true, attachedAt: true, deletedAt: true,
  } });
  const pending: string[] = [];
  for (const row of rows) {
    if (row.examId !== owner.examId || row.deletedAt || !row.availableAt || row.accessKeyHash !== links.get(row.id)) throw unavailableImage();
    if (!row.attachedAt) {
      if (row.uploaderScope !== owner.uploaderScope || row.expiresAt <= now) throw unavailableImage();
      pending.push(row.id);
    }
  }
  // Unknown IDs can be links to another installation. Our expired IDs remain
  // tombstoned so they cannot be reintroduced by a stale draft.
  if (!pending.length) return;
  const updated = await tx.qaImageAsset.updateMany({ where: { id: { in: pending }, examId: owner.examId, availableAt: { not: null },
    deletedAt: null, attachedAt: null, expiresAt: { gt: new Date() } }, data: { attachedAt: now } });
  if (updated.count !== pending.length) {
    const attached = await tx.qaImageAsset.count({ where: { id: { in: pending }, examId: owner.examId, deletedAt: null, attachedAt: { not: null } } });
    if (attached !== pending.length) throw unavailableImage();
  }
}

export async function readableQaImage(id: string, key: string) {
  const row = await prisma.qaImageAsset.findFirst({ where: { id, accessKeyHash: hashKey(key), examId: { not: null }, deletedAt: null,
    availableAt: { not: null }, OR: [{ attachedAt: { not: null } }, { expiresAt: { gt: new Date() } }] },
    select: { objectPath: true, storage: true, attachedAt: true } });
  return row ? { ...row, storage: StorageSettingsSchema.parse(row.storage) } : null;
}

export async function expireQaImageDrafts(now = new Date()) {
  const where: Prisma.QaImageAssetWhereInput = { deletedAt: null, OR: [{ examId: null }, { attachedAt: null, expiresAt: { lte: now } }] };
  const rows = await prisma.qaImageAsset.findMany({ where, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }], take: 50,
    select: { id: true, examId: true, objectPath: true, storage: true } });
  if (!rows.length) return 0;
  return prisma.$transaction(async tx => {
    let expired = 0;
    // Keep the conditional state change and physical cleanup job atomic.
    for (const row of rows.sort((a, b) => a.id.localeCompare(b.id))) {
      const updated = await tx.qaImageAsset.updateMany({ where: { ...where, id: row.id }, data: { deletedAt: now } });
      if (!updated.count) continue;
      await queueFileDeletion(tx, { kind: 'MEDIA', examId: row.examId || undefined, objectPath: row.objectPath,
        storage: deletionStorage(StorageSettingsSchema.parse(row.storage)), requestedById: 'qa-image-retention' });
      expired++;
    }
    return expired;
  }, { isolationLevel: 'ReadCommitted' });
}

const worker = globalThis as typeof globalThis & { qaDraftCleanup?: boolean };
export function startQaImageCleanup() {
  if (worker.qaDraftCleanup) return;
  worker.qaDraftCleanup = true;
  const tick = async () => {
    try {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && await expireQaImageDrafts() === 50) { /* drain ready batches */ }
    }
    catch { console.error('QA draft image cleanup failed; will retry'); }
    setTimeout(tick, 60_000).unref();
  };
  void tick();
}
