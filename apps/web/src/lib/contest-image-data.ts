import { createHash } from 'node:crypto';
import { coalesceContestRead } from './contest-read-coalescing';
import { prisma } from './db';
import { readReactionAsset } from './reaction-presentation';
import { getStorageSettings } from './settings';

type Photo = { id: string; accountHash: string; updatedAt: Date };
type Image = Uint8Array<ArrayBuffer>;
type ImageEntry = { data: Image; expiresAt: number };
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 64;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const IMAGE_TTL_MS = 5_000;
type ImageCache = {
  photoMetadata: Map<string, Promise<Photo | null>>;
  pendingImages: Map<string, Promise<Image | null>>;
  images: Map<string, ImageEntry>;
  bytes: number;
};
const runtime = globalThis as typeof globalThis & { contestImageReads?: ImageCache };
const cache: ImageCache = runtime.contestImageReads ??= { photoMetadata: new Map(), pendingImages: new Map(), images: new Map(), bytes: 0 };

function evict(key: string, entry: ImageEntry) {
  if (cache.images.delete(key)) cache.bytes -= entry.data.byteLength;
}

function readImageBytes(key: string, load: () => Promise<Image | null>) {
  const now = Date.now();
  for (const [id, entry] of cache.images) if (entry.expiresAt <= now) evict(id, entry);
  const cached = cache.images.get(key);
  if (cached) {
    cache.images.delete(key);
    cache.images.set(key, cached);
    return Promise.resolve(cached.data);
  }
  if (!cache.pendingImages.has(key) && cache.pendingImages.size >= MAX_ENTRIES) return load();
  return coalesceContestRead(cache.pendingImages, key, async () => {
    const data = await load();
    if (!data || data.byteLength > MAX_ENTRY_BYTES) return data;
    for (const [id, entry] of cache.images) {
      if (cache.images.size < MAX_ENTRIES && cache.bytes + data.byteLength <= MAX_BYTES) break;
      evict(id, entry);
    }
    cache.images.set(key, { data, expiresAt: Date.now() + IMAGE_TTL_MS });
    cache.bytes += data.byteLength;
    return data;
  });
}

export function readContestPhotoMetadata(examId: string, id: string): Promise<Photo | null> {
  return coalesceContestRead(cache.photoMetadata, JSON.stringify([examId, id]), () => prisma.contestLivePhoto.findUnique({
    where: { id, examId }, select: { id: true, accountHash: true, updatedAt: true },
  }));
}

// The caller authorizes the current metadata before requesting the versioned bytes.
export function readContestPhotoBytes(examId: string, { id, accountHash, updatedAt }: Photo) {
  return readImageBytes(JSON.stringify(['photo', examId, id, accountHash, +updatedAt]), async () => {
    const row = await prisma.contestLivePhoto.findUnique({ where: { id, examId, accountHash, updatedAt }, select: { image: true } });
    return row?.image ?? null;
  });
}

export async function readContestLogoBytes(objectPath: string) {
  const storage = await getStorageSettings();
  const destination = createHash('sha256').update(JSON.stringify(storage)).digest('base64url');
  const bytes = await readImageBytes(JSON.stringify(['logo', destination, objectPath]), async () =>
    new Uint8Array(await readReactionAsset('logo-library', objectPath, storage)));
  return bytes!;
}
