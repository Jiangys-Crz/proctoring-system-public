import path from 'node:path';
import { z } from 'zod';
import { DESKTOP_CHANNELS, DESKTOP_RELEASE_RUNTIMES, DESKTOP_TARGETS, isReleaseVersion } from '@cwnupaa/proctor-shared/desktop-release';
import { prisma } from './db';
import { desktopPublishedPrefix } from './desktop-release-quota';

export const releaseRuntime = z.enum(DESKTOP_RELEASE_RUNTIMES).optional();
export const ReleaseArtifactSchema = z.object({
  id: z.string().uuid(), channel: z.enum(DESKTOP_CHANNELS), target: z.enum(DESKTOP_TARGETS), kind: z.enum(['installer', 'update']),
  extension: z.enum(['exe', 'dmg', 'zip']), name: z.string().max(160), version: z.string().refine(isReleaseVersion), runtime: releaseRuntime,
  size: z.number().int().positive().max(1024 ** 3), sha512: z.string().regex(/^[A-Za-z0-9+/]{86}==$/), createdAt: z.string().datetime(),
});
export type ReleaseArtifact = z.infer<typeof ReleaseArtifactSchema>;

export function desktopReleaseRoot() {
  // These runtime files live in a persistent volume, outside the web bundle.
  return path.resolve(/*turbopackIgnore: true*/ process.env.DESKTOP_RELEASE_DIR || path.join(process.env.PROCTOR_UPLOAD_DIR || './uploads', 'desktop-releases'));
}
export function artifactPath(asset: Pick<ReleaseArtifact, 'id' | 'extension'>) {
  return path.join(/*turbopackIgnore: true*/ desktopReleaseRoot(), `${z.string().uuid().parse(asset.id)}.${z.enum(['exe', 'dmg', 'zip']).parse(asset.extension)}`);
}

type PublishedFile = ReleaseArtifact & { path: string };
const sharedPublished = globalThis as typeof globalThis & { desktopPublishedReads?: Map<string, Promise<PublishedFile | null>> };
const publishedReads = sharedPublished.desktopPublishedReads ??= new Map();

export async function getPublishedArtifact(filename: string) {
  if (!/^[a-f0-9-]{36}\.(exe|dmg|zip)$/.test(filename)) return null;
  const waiting = publishedReads.get(filename);
  if (waiting) return waiting;
  // Coalesce concurrent GET/range retries for this immutable ID. No cached
  // success survives the query, so administrative deletions remain visible.
  const read = readPublishedArtifact(filename).finally(() => publishedReads.delete(filename));
  publishedReads.set(filename, read);
  return read;
}

async function readPublishedArtifact(filename: string): Promise<PublishedFile | null> {
  const id = filename.split('.')[0];
  const row = await prisma.systemSetting.findUnique({ where: { key: desktopPublishedPrefix + id }, select: { value: true } });
  const result = ReleaseArtifactSchema.safeParse(row?.value);
  if (!result.success || result.data.id !== id || result.data.extension !== filename.split('.').at(-1)) return null;
  return { ...result.data, path: artifactPath(result.data) };
}
