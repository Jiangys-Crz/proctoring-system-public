import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { compareReleaseVersions, DESKTOP_CHANNELS, DESKTOP_FIXED_RUNTIME, DESKTOP_MAC_RUNTIME, DESKTOP_RELEASE_RUNTIMES,
  DESKTOP_TARGETS, isReleaseVersion, isSplitWindowsDesktopTarget, isWindowsDesktopTarget, supportsDesktopReleaseRuntime,
  type DesktopRelease, type DesktopReleaseRuntime, type DesktopTarget, type DesktopChannel } from '@cwnupaa/proctor-shared';
import { deletionStorage, queueFileDeletion } from './file-deletion';
import { prisma } from './db';
import { consumeRateLimit, reserveUploadBytes, UploadSecurityError } from './upload-security';
import { createRequestAdmission, isRequestAdmissionError } from './request-admission';
import { desktopActivePrefix as activePrefix, desktopArtifactFilename, desktopArtifactReferences, desktopAssetPrefix as assetPrefix,
  desktopPublishedPrefix as publishedPrefix, desktopReleaseBudget, desktopReleaseReservation, releaseDesktopArtifactQuota } from './desktop-release-quota';

const releaseUploadTimeout = 15 * 60_000;
const releaseOrphanAge = 24 * 60 * 60_000;
const nativeMigrationVersion = '2.0.0';
const releaseRuntime = z.enum(DESKTOP_RELEASE_RUNTIMES).optional();
function runtimeTarget(target: DesktopTarget, runtime?: DesktopReleaseRuntime) {
  return runtime ? `${target}.${runtime}` : target;
}
function activeReleaseKey(target: DesktopTarget, runtime?: DesktopReleaseRuntime) {
  return activePrefix + 'unified.' + runtimeTarget(target, runtime);
}
// Network addresses are connection choices, not separate software releases.
export function desktopReleaseChannel(_host: string | null): DesktopChannel { return 'public'; }
export async function isPublishedDesktopVersion(host: string | null, os: string | undefined, version: string | undefined,
  runtime?: DesktopReleaseRuntime, requestedTarget?: DesktopTarget) {
  if (runtime === DESKTOP_FIXED_RUNTIME && !os?.startsWith('win32 ')
    || runtime === DESKTOP_MAC_RUNTIME && !os?.startsWith('darwin ')) return false;
  const channel = desktopReleaseChannel(host);
  if (requestedTarget) {
    if (!runtime || !supportsDesktopReleaseRuntime(requestedTarget, runtime)) return false;
    const releases = await getDesktopUpdaterReleases(channel, runtime, true, requestedTarget);
    if (requestedTarget !== 'windows' || releases.length) return releases.some(release => release.version === version);
  }
  const releases = runtime ? await getDesktopUpdaterReleases(channel, runtime) : await getDesktopReleases(channel);
  if (!releases.length) return true; // Allows the first deployment to publish its installers.
  const target = os?.startsWith('win32 ') ? 'windows' : os?.startsWith('darwin ') ? 'mac' : null;
  return !!target && releases.some(item => (target === 'mac' ? item.target.startsWith('mac-') : item.target === target) && item.version === version);
}
export const ReleaseArtifactSchema = z.object({
  id: z.string().uuid(), channel: z.enum(DESKTOP_CHANNELS), target: z.enum(DESKTOP_TARGETS), kind: z.enum(['installer', 'update']),
  extension: z.enum(['exe', 'dmg', 'zip']), name: z.string().max(160), version: z.string().refine(isReleaseVersion), runtime: releaseRuntime,
  size: z.number().int().positive().max(1024 ** 3), sha512: z.string().regex(/^[A-Za-z0-9+/]{86}==$/), createdAt: z.string().datetime(),
});
type ReleaseArtifact = z.infer<typeof ReleaseArtifactSchema>;
const PublishedSchema = z.object({ channel: z.enum(DESKTOP_CHANNELS), target: z.enum(DESKTOP_TARGETS), version: z.string().refine(isReleaseVersion), runtime: releaseRuntime,
  installationMode: z.literal('manual'), notes: z.string().max(5000), publishedAt: z.string().datetime(), installer: ReleaseArtifactSchema, update: ReleaseArtifactSchema });
type PublishedRelease = z.infer<typeof PublishedSchema>;
type ActiveReleaseRead = { pending?: Promise<PublishedRelease[]> };
const releaseReads = (globalThis as typeof globalThis & { desktopActiveReleaseReads?: WeakMap<typeof prisma, ActiveReleaseRead> });
const releaseReadsByClient = releaseReads.desktopActiveReleaseReads ??= new WeakMap();
const activeReleaseRead: ActiveReleaseRead = releaseReadsByClient.get(prisma) ?? {};
releaseReadsByClient.set(prisma, activeReleaseRead);
export const PublishDesktopSchema = z.object({ channel: z.enum(DESKTOP_CHANNELS).default('public'), target: z.enum(DESKTOP_TARGETS), version: z.string().refine(isReleaseVersion), runtime: releaseRuntime,
  installationMode: z.literal('manual').default('manual'), notes: z.string().trim().max(5000).default(''), installerId: z.string().uuid(), updateId: z.string().uuid() });

export function desktopReleaseRoot() {
  // These runtime files live in a persistent volume, outside the web bundle.
  return path.resolve(/*turbopackIgnore: true*/ process.env.DESKTOP_RELEASE_DIR || path.join(process.env.PROCTOR_UPLOAD_DIR || './uploads', 'desktop-releases'));
}
export function artifactPath(asset: Pick<ReleaseArtifact, 'id' | 'extension'>) {
  return path.join(/*turbopackIgnore: true*/ desktopReleaseRoot(), `${z.string().uuid().parse(asset.id)}.${z.enum(['exe', 'dmg', 'zip']).parse(asset.extension)}`);
}
export function assertReleaseRequestOrigin(request: Request) {
  const origin = request.headers.get('origin');
  const allowed = [new URL(request.url).origin];
  if (process.env.APP_BASE_URL) allowed.push(new URL(process.env.APP_BASE_URL).origin);
  if (origin && !allowed.includes(origin)) throw new UploadSecurityError('发布请求来源无效', 403);
}
export function expectedReleaseExtension(target: DesktopTarget, kind: 'installer' | 'update') {
  return isWindowsDesktopTarget(target) ? 'exe' : kind === 'installer' ? 'dmg' : 'zip';
}
export function validReleaseBytes(extension: string, first: Buffer, last: Buffer) {
  if (extension === 'dmg') return last.length >= 512 && last.subarray(last.length - 512, last.length - 508).toString('ascii') === 'koly';
  if (extension === 'zip') return first.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]));
  if (first.length < 64 || first.subarray(0, 2).toString('ascii') !== 'MZ') return false;
  const pe = first.readUInt32LE(60);
  return pe >= 64 && pe + 4 <= first.length && first.subarray(pe, pe + 4).equals(Buffer.from('PE\0\0'));
}

const releaseState = globalThis as typeof globalThis & { desktopUploadAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireReleaseUpload = releaseState.desktopUploadAdmission ??= createRequestAdmission(2, 8, 5_000);

/** Raw, authenticated streaming avoids buffering installation packages in the proxy or server heap. */
export async function uploadDesktopArtifact(request: Request, userId: string) {
  const query = new URL(request.url).searchParams;
  const target = z.enum(DESKTOP_TARGETS).parse(query.get('target'));
  z.enum(DESKTOP_CHANNELS).parse(query.get('channel') || 'public'); // Accept old upload URLs.
  const channel = 'public' as const;
  const kind = z.enum(['installer', 'update']).parse(query.get('kind'));
  const version = z.string().refine(isReleaseVersion).parse(query.get('version'));
  const runtime = releaseRuntime.parse(query.get('runtime') ?? undefined);
  if (!supportsDesktopReleaseRuntime(target, runtime)) throw new UploadSecurityError('客户端类型无效');
  const extension = expectedReleaseExtension(target, kind);
  const name = `proctor-${version}-unified-${target}${runtime ? '-' + runtime : ''}.${extension}`;
  const length = Number(request.headers.get('content-length'));
  const limit = 1024 ** 3;
  if (!Number.isSafeInteger(length) || length < 512 || length > limit) throw new UploadSecurityError('安装包需在 512 B 至 1 GiB 之间', 413);
  if (!request.body) throw new UploadSecurityError('没有收到安装包');
  const source = request.body;
  const release = await acquireReleaseUpload(request.signal).catch(error => {
    if (isRequestAdmissionError(error)) throw new UploadSecurityError(request.signal.aborted ? '安装包上传已取消' : '安装包上传繁忙，请稍后重试', request.signal.aborted ? 408 : 429);
    throw error;
  });
  const id = randomUUID();
  const temporary = path.join(desktopReleaseRoot(), `${id}.partial`);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  const head = Buffer.alloc(1024 ** 2), tail = Buffer.alloc(512);
  let bytes = 0, headBytes = 0, reserved = false, renamed = false, timedOut = false;
  const hash = createHash('sha512');
  const deadline = Date.now() + releaseUploadTimeout;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  const timer = setTimeout(() => { timedOut = true; cancel(); }, releaseUploadTimeout);
  timer.unref?.();
  try {
    reader = source.getReader();
    request.signal.addEventListener('abort', cancel, { once: true });
    if (request.signal.aborted) throw new UploadSecurityError('安装包上传已取消', 408);
    await consumeRateLimit(`desktop-release:${userId}`, 30, 60 * 60_000);
    // Charge only accepted upload work, before reading the package body.
    await reserveUploadBytes(desktopReleaseBudget, length, 40 * 1024 ** 3, desktopReleaseReservation(id));
    reserved = true;
    await mkdir(desktopReleaseRoot(), { recursive: true, mode: 0o700 });
    file = await open(temporary, 'wx', 0o600);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > length || bytes > limit) { await reader.cancel(); throw new UploadSecurityError('安装包大小超出声明', 413); }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (headBytes < head.length) headBytes += chunk.copy(head, headBytes, 0, Math.min(chunk.length, head.length - headBytes));
      if (chunk.length >= tail.length) chunk.copy(tail, 0, chunk.length - tail.length);
      else { tail.copyWithin(0, chunk.length); chunk.copy(tail, tail.length - chunk.length); }
      hash.update(chunk);
      // FileHandle.write may perform a short write even on a regular file.
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new Error('安装包写入中断');
        offset += bytesWritten;
      }
    }
    if (timedOut || Date.now() >= deadline) throw new UploadSecurityError('安装包上传超时', 408);
    if (request.signal.aborted) throw new UploadSecurityError('安装包上传已取消', 408);
    if (bytes !== length || !validReleaseBytes(extension, head.subarray(0, headBytes), tail)) throw new UploadSecurityError('安装包格式或长度无效');
    await file.sync(); await file.close(); file = undefined;
    if (Date.now() >= deadline) throw new UploadSecurityError('安装包上传超时', 408);
    if (request.signal.aborted) throw new UploadSecurityError('安装包上传已取消', 408);
    const asset: ReleaseArtifact = { id, channel, target, kind, version, name, extension, ...(runtime ? { runtime } : {}), size: bytes, sha512: hash.digest('base64'), createdAt: new Date().toISOString() };
    await rename(temporary, artifactPath(asset));
    renamed = true;
    // A lost database response can hide a committed insert. Keep the immutable
    // file and let the reference-aware maintenance pass classify it later.
    await prisma.systemSetting.create({ data: { key: assetPrefix + id, value: asset } });
    return asset;
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', cancel);
    try {
      await file?.close().catch(() => {});
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      if (!renamed) {
        await rm(temporary, { force: true });
        if (reserved) await releaseDesktopArtifactQuota(`${id}.partial`);
      }
    } catch { console.error('Desktop upload cleanup deferred'); }
    finally { release(); }
  }
}

function desktopFileStorage() {
  return deletionStorage({ provider: 'LOCAL', localUploadDir: desktopReleaseRoot(), s3: { region: 'auto', forcePathStyle: true } });
}

export async function auditDesktopReleaseOrphans({ apply = false, now = new Date() }: { apply?: boolean; now?: Date } = {}) {
  if (!Number.isFinite(+now)) throw new Error('安装包扫描时间无效');
  const root = desktopReleaseRoot();
  const directory = await opendir(/* turbopackIgnore: true */ root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!directory) return { count: 0, bytes: 0, queued: 0 };
  const cutoff = +now - releaseOrphanAge;
  const storage = desktopFileStorage();
  let count = 0, bytes = 0, queued = 0;
  try {
    const protectedIds = await desktopArtifactReferences();
    for await (const entry of directory) {
      if (!entry.isFile()) continue;
      const match = desktopArtifactFilename.exec(entry.name);
      if (!match || !z.string().uuid().safeParse(match[1]).success || protectedIds.has(match[1])) continue;
      const info = await lstat(/* turbopackIgnore: true */ path.join(root, entry.name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!info?.isFile() || info.mtimeMs >= cutoff) continue;
      count++;
      bytes += info.size;
      if (apply) {
        await queueFileDeletion(prisma, { kind: 'INSTALLER', objectPath: entry.name, storage, requestedById: 'desktop-release-orphan-audit' });
        queued++;
      }
    }
  } finally {
    await directory.close().catch(() => {});
  }
  return { count, bytes, queued };
}

// Retain the newest previously published package for each platform. Legacy
// public/intranet rows and file IDs remain intact so old links keep working.
function unifiedPublished(rows: Array<{ value: unknown }>) {
  const byTarget = new Map<string, PublishedRelease>();
  for (const row of rows) {
    const parsed = PublishedSchema.safeParse(row.value);
    if (!parsed.success) continue;
    const track = runtimeTarget(parsed.data.target, parsed.data.runtime);
    const previous = byTarget.get(track);
    const comparison = previous ? compareReleaseVersions(parsed.data.version, previous.version) : 1;
    if (!previous || comparison > 0 || comparison === 0 && parsed.data.publishedAt > previous.publishedAt) byTarget.set(track, parsed.data);
  }
  return [...byTarget.values()];
}

/** Simultaneous client version checks share one read. Keep no TTL cache so
 * each new wave checks the currently published version, even across workers. */
function activePublishedReleases() {
  if (activeReleaseRead.pending) return activeReleaseRead.pending;
  const pending = prisma.systemSetting.findMany({ where: { key: { startsWith: activePrefix } }, select: { value: true } })
    .then(unifiedPublished).finally(() => {
      if (activeReleaseRead.pending === pending) activeReleaseRead.pending = undefined;
    });
  activeReleaseRead.pending = pending;
  return pending;
}

export async function publishDesktopRelease(input: z.infer<typeof PublishDesktopSchema>) {
  if (!supportsDesktopReleaseRuntime(input.target, input.runtime)) throw new UploadSecurityError('客户端类型无效');
  const published = await prisma.$transaction(async tx => {
    const key = activeReleaseKey(input.target, input.runtime);
    await tx.systemSetting.upsert({ where: { key }, create: { key, value: {} }, update: {} });
    await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${key} FOR UPDATE`;
    const old = unifiedPublished(await tx.systemSetting.findMany({ where: { key: { startsWith: activePrefix } } })).find(release => release.target === input.target && release.runtime === input.runtime);
    if (old && compareReleaseVersions(input.version, old.version) <= 0) throw new UploadSecurityError('新版本号必须高于已发布版本，已发布包不可覆盖', 409);
    for (const id of [...new Set([input.installerId, input.updateId])].sort()) await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${assetPrefix + id} FOR UPDATE`;
    const rows = await tx.systemSetting.findMany({ where: { key: { in: [assetPrefix + input.installerId, assetPrefix + input.updateId] } } });
    const assets = rows.map(row => ReleaseArtifactSchema.parse(row.value));
    const installer = assets.find(asset => asset.id === input.installerId);
    const update = assets.find(asset => asset.id === input.updateId);
    if (!installer || !update || installer.target !== input.target || update.target !== input.target || installer.version !== input.version || update.version !== input.version
      || installer.extension !== expectedReleaseExtension(input.target, 'installer') || update.extension !== installer.extension
      || installer.kind !== 'installer' || installer.id !== update.id || installer.runtime !== input.runtime) {
      throw new UploadSecurityError('安装包和更新包必须对应同一系统、架构与版本');
    }
    for (const asset of [installer]) {
      const info = await stat(/*turbopackIgnore: true*/ artifactPath(asset)).catch(() => null);
      if (!info || !info.isFile() || info.size !== asset.size) throw new UploadSecurityError('安装包缺失或不完整，无法发布');
    }
    const release = { channel: 'public' as const, target: input.target, version: input.version, installationMode: input.installationMode,
      notes: input.notes, publishedAt: new Date().toISOString(), ...(input.runtime ? { runtime: input.runtime } : {}), installer, update };
    for (const asset of [installer]) await tx.systemSetting.upsert({ where: { key: publishedPrefix + asset.id },
      create: { key: publishedPrefix + asset.id, value: asset }, update: {} });
    await tx.systemSetting.update({ where: { key }, data: { value: release } });
    return release;
  }, { timeout: 15_000, isolationLevel: 'ReadCommitted' });
  activeReleaseRead.pending = undefined;
  return published;
}
function publicRelease(release: PublishedRelease, channel: DesktopChannel = 'public'): DesktopRelease {
  const file = (asset: ReleaseArtifact) => ({ id: asset.id, name: asset.name, size: asset.size, sha512: asset.sha512,
    url: `/api/desktop/releases/files/${asset.id}.${asset.extension}` });
  return { channel, target: release.target, version: release.version, installationMode: release.installationMode, notes: release.notes, publishedAt: release.publishedAt,
    installer: file(release.installer), update: file(release.update), feedUrl: `/api/desktop/updates/${channel}/${release.target}/`,
    ...(release.runtime ? { runtime: release.runtime } : {}) };
}
export async function getDesktopReleases(channel?: DesktopChannel, runtime?: DesktopReleaseRuntime, fallback = true): Promise<DesktopRelease[]> {
  const releases = await activePublishedReleases();
  const selected = releases.filter(release => release.runtime === runtime);
  // A wx build at the current legacy version may log in before a wx upgrade
  // is published. The installer feed itself always requests a strict match.
  const available = runtime && fallback && !selected.length ? releases.filter(release => !release.runtime) : selected;
  // Both network addresses serve the same version within each runtime.
  return available.map(release => publicRelease(release, channel || 'public'));
}

export async function getDesktopUpdaterReleases(channel: DesktopChannel, runtime?: DesktopReleaseRuntime, fallback = true,
  target?: DesktopTarget): Promise<DesktopRelease[]> {
  const published = await activePublishedReleases();
  if (runtime) {
    const selected = published.filter(release => release.runtime === runtime &&
      (target ? release.target === target : !isSplitWindowsDesktopTarget(release.target)));
    if (selected.length || !fallback) return selected.map(release => publicRelease(release, channel));
    if (target === 'windows-arm64') return [];
    // Existing x64 installs can check the unified track while the split release is staged.
    const compatible = target === 'windows-x64'
      ? published.filter(release => release.target === 'windows' && release.runtime === runtime)
      : published.filter(release => !release.runtime && (target ? release.target === target : !isSplitWindowsDesktopTarget(release.target)));
    return compatible.map(release => publicRelease(release, channel));
  }

  // The Electron updater requests the unified target without a runtime. Keep
  // older migration packages available until an equal or newer Electron build.
  const byTarget = new Map<DesktopTarget, PublishedRelease>();
  for (const release of published) {
    if (isSplitWindowsDesktopTarget(release.target) || (target && release.target !== target)) continue;
    if (release.runtime && (!supportsDesktopReleaseRuntime(release.target, release.runtime)
      || compareReleaseVersions(release.version, nativeMigrationVersion) < 0)) continue;
    const previous = byTarget.get(release.target);
    const comparison = previous ? compareReleaseVersions(release.version, previous.version) : 1;
    if (comparison > 0 || comparison === 0 && !release.runtime) byTarget.set(release.target, release);
  }
  return [...byTarget.values()].map(release => publicRelease(release, channel));
}

export async function getDesktopArtifacts(runtime?: DesktopReleaseRuntime) {
  const [rows, activeRows, published] = await Promise.all([
    prisma.systemSetting.findMany({ where: { key: { startsWith: assetPrefix } }, orderBy: { updatedAt: 'desc' } }),
    prisma.systemSetting.findMany({ where: { key: { startsWith: activePrefix } } }),
    prisma.systemSetting.findMany({ where: { key: { startsWith: publishedPrefix } }, select: { key: true } })
  ]);
  const active = new Set(unifiedPublished(activeRows).flatMap(r => [r.installer.id, r.update.id]));
  const released = new Set(published.map(r => r.key.slice(publishedPrefix.length)));
  return rows.flatMap(row => {
    const asset = ReleaseArtifactSchema.parse(row.value);
    if (asset.runtime !== runtime) return [];
    return [{ ...asset, channel: 'public' as const, status: active.has(asset.id) ? 'active' : released.has(asset.id) ? 'historical' : 'unpublished',
      downloadUrl: `/api/settings/desktop-releases/files/${asset.id}` }];
  });
}
export async function deleteDesktopArtifacts(ids: string[], userId: string) {
  const observed = await prisma.systemSetting.findMany({ where: { key: { in: ids.map(id => assetPrefix + id) } } });
  const assets = observed.map(row => ReleaseArtifactSchema.parse(row.value));
  const storage = desktopFileStorage();
  const deleted = await prisma.$transaction(async tx => {
    for (const key of [...new Set(assets.map(asset => activeReleaseKey(asset.target, asset.runtime)))].sort()) {
      await tx.systemSetting.upsert({ where: { key }, create: { key, value: {} }, update: {} });
      await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${key} FOR UPDATE`;
    }
    for (const id of [...new Set(ids)].sort()) await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${assetPrefix + id} FOR UPDATE`;
    const activeRows = await tx.systemSetting.findMany({ where: { key: { startsWith: activePrefix } } });
    const current = new Set(unifiedPublished(activeRows).flatMap(r => [r.installer.id, r.update.id]));
    if (ids.some(id => current.has(id))) throw new UploadSecurityError('正在发布的最新版安装包不能删除，请先发布更高版本', 409);
    const rows = await tx.systemSetting.findMany({ where: { key: { in: ids.map(id => assetPrefix + id) } } });
    const removing = rows.map(row => ReleaseArtifactSchema.parse(row.value));
    const keys = removing.flatMap(({ id }) => [assetPrefix + id, publishedPrefix + id]);
    const removedIds = new Set(removing.map(asset => asset.id));
    // A legacy pointer may reference two packages in the same deletion batch.
    for (const pointer of activeRows) {
      const release = PublishedSchema.safeParse(pointer.value);
      if (release.success && [release.data.installer.id, release.data.update.id].some(id => removedIds.has(id))) keys.push(pointer.key);
    }
    await tx.systemSetting.deleteMany({ where: { key: { in: keys } } });
    for (const { id, extension } of removing) await queueFileDeletion(tx, {
      kind: 'INSTALLER', objectPath: `${id}.${extension}`, storage, requestedById: userId,
    });
    return { removed: removing.length };
  }, { timeout: 60_000, isolationLevel: 'ReadCommitted' });
  activeReleaseRead.pending = undefined;
  return deleted;
}

export function desktopUpdateMetadata(release: DesktopRelease) {
  return { version: release.version, files: [{ url: release.update.url, sha512: release.update.sha512, size: release.update.size }],
    path: release.update.url, sha512: release.update.sha512, releaseDate: release.publishedAt, releaseNotes: release.notes,
    ...(release.runtime ? { runtime: release.runtime } : {}) };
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
  const row = await prisma.systemSetting.findUnique({ where: { key: publishedPrefix + id }, select: { value: true } });
  const result = ReleaseArtifactSchema.safeParse(row?.value);
  if (!result.success || result.data.id !== id || result.data.extension !== filename.split('.').at(-1)) return null;
  return { ...result.data, path: artifactPath(result.data) };
}
