import path from 'node:path';
import { open, realpath } from 'node:fs/promises';
import { prisma } from '@/lib/db';
import { options } from '@/lib/http';
import { getStorageSettings } from '@/lib/settings';
import { byteRange, rangeRequest, storageStatus, s3MediaResponse } from '@/lib/s3-media-response';
import { nodeReadableBody } from '@/lib/node-readable-body';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { holdAttachment } from '@/lib/attachment-admission';
import { isReactionSubmissionId } from '@/lib/reaction-submission-id';
import { isLocalRecordingStagingPath } from '@/lib/storage';
import { reactionRouteError, requireReactionAdmin } from '../../../_shared';

const fileFields = { camera: 'cameraPath', desktop: 'desktopPath', reaction: 'reactionPath', metadata: 'metadataPath' } as const;
type FileKind = keyof typeof fileFields;
const shared = globalThis as typeof globalThis & { reactionReplayAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireReplay = shared.reactionReplayAdmission ??= createRequestAdmission(4, 32, 3000);

async function replay(request: Request, context: { params: Promise<{ id: string; reactionId: string; kind: string }> }, retain: (release: () => void) => void) {
  try {
    const { id, reactionId, kind } = await context.params;
    await requireReactionAdmin(id);
    if (!Object.prototype.hasOwnProperty.call(fileFields, kind)) return new Response('Not found', { status: 404 });
    const item = await prisma.reaction.findFirst({ where: { id: reactionId, examId: id,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    }, select: {
      status: true, submissionId: true, cameraPath: true, desktopPath: true, reactionPath: true, metadataPath: true,
    } });
    if (!item || item.status === 'EXPIRED') return new Response('Not found', { status: 404 });
    const objectPath = item[fileFields[kind as FileKind]];
    if (!objectPath) return new Response('Not found', { status: 404 });
    // The database chooses the object. A URL can never supply a storage key.
    if (!objectPath.startsWith('reactions/') || objectPath.includes('\\') || objectPath.includes('\0') || objectPath.split('/').some(part => !part || part === '.' || part === '..')) return new Response('Forbidden', { status: 403 });
    const settings = await getStorageSettings();
    const head = request.method === 'HEAD';
    const requestedRange = head ? null : request.headers.get('range');
    const range = requestedRange ? rangeRequest(requestedRange) : null;
    const download = new URL(request.url).searchParams.get('download') === '1';
    const filename = kind === 'reaction' && isReactionSubmissionId(item.submissionId) ? `${item.submissionId}.mp4` : `${kind}.${kind === 'metadata' ? 'json' : 'mp4'}`;
    const headers = new Headers({
      'content-type': kind === 'metadata' ? 'application/json; charset=utf-8' : 'video/mp4',
      'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'cache-control': 'private, no-store', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
    });
    const invalidObject = () => new Response('Invalid object', { status: 502, headers: { 'cache-control': 'private, no-store' } });
    const invalidRange = (size: number) => {
      if (!Number.isSafeInteger(size) || size < 0) return invalidObject();
      headers.set('content-range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    };
    if (settings.provider === 'S3') return await s3MediaResponse(settings, objectPath, request, headers, retain);

    const configuredRoot = path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir || './uploads');
    if (isLocalRecordingStagingPath(configuredRoot) || isLocalRecordingStagingPath(objectPath)) return new Response('Not found', { status: 404 });
    const root = await realpath(configuredRoot);
    const localPath = await realpath(path.join(root, objectPath));
    if (!localPath.startsWith(`${root}${path.sep}`)) return new Response('Forbidden', { status: 403 });
    if (isLocalRecordingStagingPath(localPath)) return new Response('Not found', { status: 404 });
    const file = await open(/* turbopackIgnore: true */ localPath, 'r');
    let handedOff = false;
    try {
      const info = await file.stat();
      if (!info.isFile()) return new Response('Not found', { status: 404 });
      const { size } = info;
      if (!Number.isSafeInteger(size) || size < 0) return invalidObject();
      const bounds = range ? byteRange(range, size) : null;
      if (requestedRange && !bounds) return invalidRange(size);
      headers.set('content-length', String(bounds ? bounds.end - bounds.start + 1 : size));
      if (bounds) headers.set('content-range', `bytes ${bounds.start}-${bounds.end}/${size}`);
      if (head || !size) return new Response(null, { headers });
      const body = nodeReadableBody(file.createReadStream({ ...bounds, signal: request.signal, highWaterMark: 64 * 1024 }));
      handedOff = true;
      return new Response(body, { status: bounds ? 206 : 200, headers });
    } finally { if (!handedOff) await file.close(); }
  } catch (error) {
    if (storageStatus(error) === 404 || error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) return new Response('Not found', { status: 404 });
    return reactionRouteError(error);
  }
}

export async function GET(request: Request, context: { params: Promise<{ id: string; reactionId: string; kind: string }> }) {
  let release: (() => void) | undefined;
  let releaseStorage: (() => void) | undefined;
  try {
    release = await acquireReplay(request.signal);
    const response = await replay(request, context, cleanup => { releaseStorage = cleanup; });
    if (!response.ok || !response.body) return response;
    const slot = release, storage = releaseStorage;
    const held = holdAttachment(response, request.signal, () => { slot(); storage?.(); }, 90_000, 'idle');
    release = undefined;
    releaseStorage = undefined;
    return held;
  } catch (error) {
    if (!isRequestAdmissionError(error)) throw error;
    return new Response('Replay downloads busy', { status: 503, headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '2' } });
  } finally { release?.(); releaseStorage?.(); }
}

export const HEAD = GET;
export const OPTIONS = options;
