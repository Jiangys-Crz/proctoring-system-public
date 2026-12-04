import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { prisma } from './db';
import { LOCAL_RECORDING_STAGING } from './storage';
import { RECORDING_RETENTION_MS } from './recording-retention-policy';

export type IncidentFile = { filename: string; partial: boolean };
const statuses = ['complete', 'partial', 'retry'] as const;
const retryAge = 5 * 60_000;

function cacheRoot() {
  return path.resolve(/* turbopackIgnore: true */ process.cwd(), process.env.PROCTOR_UPLOAD_DIR || './uploads', LOCAL_RECORDING_STAGING, 'incident-videos');
}

async function directory(id: string) {
  if (!/^[a-z0-9_-]{1,191}$/i.test(id)) throw new Error('Invalid incident ID');
  const root = cacheRoot();
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Resolve the configured volume itself (deployments can mount it via a symlink).
  const uploads = await realpath(path.dirname(path.dirname(root)));
  if (await realpath(dir) !== path.join(uploads, LOCAL_RECORDING_STAGING, 'incident-videos', id)) throw new Error('Invalid cache directory');
  return dir;
}

export async function findIncidentFile(id: string, expires: number, key: string): Promise<IncidentFile | null> {
  const dir = await directory(id);
  for (const status of statuses) {
    const filename = path.join(dir, expires + '-' + key + '.' + status + '.mp4');
    const file = await lstat(filename).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return null; });
    if (file?.isFile() && file.size && (status !== 'retry' || file.mtimeMs + retryAge > Date.now())) return { filename, partial: status !== 'complete' };
  }
  return null;
}

export async function saveIncidentFile(id: string, expires: number, key: string, movie: { filename: string; partial: boolean; retry: boolean }) {
  const dir = await directory(id);
  const temporary = path.join(dir, randomUUID() + '.tmp');
  const status = movie.retry ? 'retry' : movie.partial ? 'partial' : 'complete';
  const filename = path.join(dir, expires + '-' + key + '.' + status + '.mp4');
  try {
    await pipeline(createReadStream(movie.filename), createWriteStream(temporary, { mode: 0o600, flags: 'wx' }));
    await rename(temporary, filename);
  } finally { await rm(temporary, { force: true }); }
  return { filename, partial: movie.partial };
}

// Sweep only this derived-file namespace. Deletion of a source or a change in
// authorization already makes the cached movie unreachable on the next seek.
export async function sweepIncidentFiles(now = Date.now()) {
  const root = cacheRoot();
  const ids = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return []; });
  const dirs = ids.filter(d => d.isDirectory() && /^[a-z0-9_-]{1,191}$/i.test(d.name)).map(d => d.name);
  for (let offset = 0; offset < dirs.length; offset += 100) {
    const batch = dirs.slice(offset, offset + 100);
    const live = await prisma.alert.findMany({ where: { id: { in: batch }, createdAt: { gt: new Date(now - RECORDING_RETENTION_MS) }, evidenceDeletedAt: null,
      candidateId: { not: null }, exam: { recordingsDeletedAt: null } }, select: { id: true } });
    const keep = new Set(live.map(alert => alert.id));
    for (const id of batch) {
      const dir = path.join(root, id);
      if (!keep.has(id)) { await rm(dir, { force: true, recursive: true }); continue; }
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const filename = path.join(dir, entry.name);
        if (entry.name.endsWith('.tmp')) {
          const file = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (file && file.mtimeMs + 3600_000 < now) await rm(filename, { force: true });
        }
        const expires = /^(\d+)-[a-f0-9]{64}\.(complete|partial|retry)\.mp4$/.exec(entry.name)?.[1];
        if (expires && Number(expires) <= now) await rm(filename, { force: true });
      }
    }
  }
}

export async function removeEarlierIncidentVersions(id: string, keep: string, checkedAt: number) {
  const dir = await directory(id);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+-[a-f0-9]{64}\.(complete|partial|retry)\.mp4$/.test(entry.name)) continue;
    const filename = path.join(dir, entry.name);
    if (filename === keep) continue;
    // A competing render may just have published a newer snapshot. It must
    // recheck authorization itself before becoming the version served.
    const file = await lstat(filename).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return null; });
    if (file && file.mtimeMs < checkedAt) await rm(filename, { force: true });
  }
}
