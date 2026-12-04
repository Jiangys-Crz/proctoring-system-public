import { prisma } from '@/lib/db';
import { createHash } from 'node:crypto';
import { mediaHasReferences, objectHash } from '@/lib/file-deletion';
import { examCleanupIdentifier } from '@/lib/exam-file-sweep';
import { options } from '@/lib/http';
import path from 'node:path';
import { open, realpath } from 'node:fs/promises';
import { getStorageSettings } from '@/lib/settings';
import { isFullRecordingArchivePath, isLiveRecordingObjectPath, isLocalRecordingStagingPath, verifySignedLocalObjectUrl } from '@/lib/storage';
import { s3MediaResponse, storageStatus } from '@/lib/s3-media-response';
import { nodeReadableBody } from '@/lib/node-readable-body';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { holdAttachment } from '@/lib/attachment-admission';
import { isSharedLiveFramePath } from '@/lib/live-frame-path';
import { transferConcurrency } from '@/lib/transfer-concurrency';
import { canonicalMediaObjectKey } from '@/lib/media-object-references';

const shared = globalThis as typeof globalThis & {
  mediaFileImageAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaFileAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaFileHeadAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaDeletionReads?: Map<string, Promise<boolean>>;
};
const acquireImage = shared.mediaFileImageAdmission ??= createRequestAdmission(transferConcurrency('IMAGE_DOWNLOAD_MAX_CONCURRENT', 24, 64), 192, 3000);
const acquireMedia = shared.mediaFileAdmission ??= createRequestAdmission(transferConcurrency('MEDIA_DOWNLOAD_MAX_CONCURRENT', 12, 48), 128, 5000);
const acquireHead = shared.mediaFileHeadAdmission ??= createRequestAdmission(8, 64, 3000);
const deletionReads = shared.mediaDeletionReads ??= new Map<string, Promise<boolean>>();

function examNamespace(objectKey: string) {
  if (canonicalMediaObjectKey(objectKey) !== objectKey) return undefined;
  const [first, second, third] = objectKey.split('/');
  if (!third) return undefined;
  const id = first === 'qa' || first === 'screen-control' || first === 'reactions' ? second : first;
  return examCleanupIdentifier.test(id) ? id : undefined;
}

async function legacyDeletionPending(objectKey: string, hash: string) {
  const examId = examNamespace(objectKey);
  const media = { kind: 'MEDIA', objectHash: hash };
  const job = await prisma.fileDeletionJob.findFirst({
    where: examId ? { OR: [media, { kind: 'EXAM_SWEEP', objectHash: objectHash(examId), examId }] } : media,
    // Keep the existing per-file deletion decision authoritative when both
    // the file and the exam have a tombstone.
    orderBy: { kind: 'desc' },
    select: { kind: true },
  });
  if (!job || job.kind !== 'EXAM_SWEEP') return Boolean(job);
  // Older uploads may lack a current row in the deleted exam. Other exams
  // may still reference the same immutable key, so verify before denying it.
  return !await mediaHasReferences(prisma, objectKey, await getStorageSettings());
}

function deletionPending(objectKey: string) {
  const hash = objectHash(objectKey);
  const pending = deletionReads.get(hash);
  if (pending) return pending;
  // Coalesce parallel seeks for one key without keeping stale negative results.
  const deleted = isLiveRecordingObjectPath(objectKey)
    ? prisma.mediaSegment.findFirst({ where: { objectPath: objectKey, deletedAt: null, liveRecordingExpiresAt: { gt: new Date() } }, select: { id: true } }).then(record => !record)
    : isFullRecordingArchivePath(objectKey)
      ? prisma.fullRecordingArchive.findUnique({ where: { objectPath: objectKey, expiresAt: { gt: new Date() } }, select: { id: true } }).then(record => !record)
      : legacyDeletionPending(objectKey, hash);
  const read = deleted.finally(() => deletionReads.delete(hash));
  deletionReads.set(hash, read);
  return read;
}

function contentType(filename: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.webm') && lower.includes('voice')) return 'audio/webm';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

async function downloadFile(request: Request, key: string[], mime: string, retain: (release: () => void) => void) {
  const objectPath = key.join('/');
  if (await deletionPending(objectPath)) return new Response('Not found', { status: 404 });
  const settings = await getStorageSettings();
  if (settings.provider === 'S3' && canonicalMediaObjectKey(objectPath) === objectPath) {
    let releaseRemote: (() => void) | undefined;
    try {
      const response = await s3MediaResponse(settings, objectPath, request, new Headers({ 'content-type': mime,
        'cache-control': 'private, no-store', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' }), cleanup => { releaseRemote = cleanup; });
      if (response.status !== 404) {
        if (releaseRemote) retain(releaseRemote);
        return response;
      }
    } catch (error) {
      if (storageStatus(error) !== 404) {
        releaseRemote?.();
        return new Response('Storage unavailable', { status: 502 });
      }
    }
    // Signed links issued before switching to S3 may still name a local file.
    releaseRemote?.();
  }
  const root = path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir || './uploads');
  if (isLocalRecordingStagingPath(root)) return new Response('Not found', { status: 404 });
  let opened: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const [fullPath, realRoot] = await Promise.all([realpath(path.resolve(root, ...key)), realpath(root)]);
    if (!fullPath.startsWith(`${realRoot}${path.sep}`)) return new Response('Forbidden', { status: 403 });
    if (isLocalRecordingStagingPath(fullPath)) return new Response('Not found', { status: 404 });
    opened = await open(/* turbopackIgnore: true */ fullPath, 'r');
    const info = await opened.stat({ bigint: true });
    if (!info.isFile()) return new Response('Not found', { status: 404 });
    const size = Number(info.size);
    if (!Number.isSafeInteger(size) || size < 0) return new Response('Invalid file', { status: 502 });
    const etag = `"${createHash('sha256').update(`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`).digest('base64url')}"`;
    const headers = new Headers({
      'content-type': mime,
      'cache-control': 'private, no-store',
      'accept-ranges': 'bytes',
      etag,
      'x-content-type-options': 'nosniff'
    });
    if (request.headers.get('if-none-match')?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag)) {
      return new Response(null, { status: 304, headers });
    }
    const ifRange = request.headers.get('if-range');
    const range = request.method === 'HEAD' || ifRange && ifRange !== etag ? null : request.headers.get('range');
    let start = 0;
    let end = size - 1;
    if (range) {
      const invalid = () => new Response(null, { status: 416, headers: { 'cache-control': 'private, no-store', 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' } });
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) return invalid();
      if ((match[1] && !Number.isSafeInteger(Number(match[1]))) || (match[2] && !Number.isSafeInteger(Number(match[2])))) {
        return invalid();
      }
      if (match[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else start = Math.max(0, size - Number(match[2]));
      if (start > end || start >= size) return invalid();
      headers.set('content-range', `bytes ${start}-${end}/${size}`);
    }
    headers.set('content-length', String(Math.max(0, end - start + 1)));
    if (request.method === 'HEAD') return new Response(null, { headers });
    const body = size ? nodeReadableBody(opened.createReadStream({ start, end, highWaterMark: 64 * 1024, signal: request.signal })) : null;
    if (body) opened = undefined; // The stream now owns the descriptor.
    return new Response(body, { status: range ? 206 : 200, headers });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return new Response('Not found', { status: 404 });
    throw error;
  } finally { await opened?.close().catch(() => {}); }
}

export async function GET(request: Request, context: { params: Promise<{ key: string[] }> }) {
  let release: (() => void) | undefined;
  let releaseStorage: (() => void) | undefined;
  try {
    const { key } = await context.params;
    const { searchParams } = new URL(request.url);
    const objectKey = key.join('/');
    const expiry = searchParams.get('exp');
    if (key[0] === 'reactions') return new Response('Use the authenticated Reaction download endpoint', { status: 403 });
    if (isLocalRecordingStagingPath(objectKey)) return new Response('Not found', { status: 404 });
    if (!verifySignedLocalObjectUrl(objectKey, expiry, searchParams.get('sig'))) return new Response('Forbidden', { status: 403 });
    if (isSharedLiveFramePath(objectKey)) return new Response('Not found', { status: 404 });
    const mime = contentType(key.at(-1) || '');
    const image = mime.startsWith('image/');
    release = await (request.method === 'HEAD' ? acquireHead : image ? acquireImage : acquireMedia)(request.signal);
    if (request.signal.aborted) return new Response(null, { status: 408 });
    const response = await downloadFile(request, key, mime, cleanup => { releaseStorage = cleanup; });
    if (!response.ok || !response.body) return response;
    const slot = release, storage = releaseStorage;
    const streamed = holdAttachment(response, request.signal, () => { slot(); storage?.(); }, image ? 60_000 : 90_000, image ? 'total' : 'idle');
    release = undefined;
    releaseStorage = undefined;
    return streamed;
  } catch (error) {
    if (!isRequestAdmissionError(error)) throw error;
    return new Response('Downloads busy', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3' } });
  } finally { release?.(); releaseStorage?.(); }
}

export async function HEAD(request: Request, context: { params: Promise<{ key: string[] }> }) { return GET(request, context); }
export const OPTIONS = options;
