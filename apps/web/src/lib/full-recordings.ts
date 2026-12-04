import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { MediaChannel, Prisma } from '@prisma/client';
import { prisma } from './db';
import { fullRecordingTrackId, type fullRecordingTracks } from './full-recording-archive';
import { getStorageSettings } from './settings';
import { isLocalRecordingStagingPath } from './storage';
import { canonicalMediaObjectKey } from './media-object-references';
import { openS3ObjectStream } from './s3-object-stream';
import { byteRange, rangeRequest, s3MediaResponse, storageStatus } from './s3-media-response';
import { holdAttachment } from './attachment-admission';
import { nodeReadableBody } from './node-readable-body';
import { attachmentDisposition } from './statement-download';
import type { StoredZipEntry } from './stored-zip';

type Track = Awaited<ReturnType<typeof fullRecordingTracks>>[number];
type File = { examId: string; candidateId: string | null; objectPath: string | null; byteSize: number };
const channels: Record<string, string> = { DESKTOP_SCREEN: '电脑屏幕', DESKTOP_CAMERA: '电脑摄像头', MOBILE_CAMERA: '第二机位' };

function sourceScope(examId: string, candidate: Prisma.CandidateWhereInput): Prisma.MediaSegmentWhereInput {
  return { examId, candidate, exam: { recordingsDeletedAt: null }, id: { startsWith: 'stream_' }, deletedAt: null, liveRecordingExpiresAt: { gt: new Date() } };
}

export function fullRecordingFile(examId: string, candidate: Prisma.CandidateWhereInput, segmentId: string) {
  return prisma.mediaSegment.findFirst({
    where: { ...sourceScope(examId, candidate), id: { equals: segmentId, startsWith: 'stream_' },
      OR: [{ fullRecording: true }, { fullArchivedAt: { not: null } }] },
    select: { examId: true, candidateId: true, objectPath: true, byteSize: true },
  });
}

export async function fullRecordingArchiveFile(examId: string, candidate: Prisma.CandidateWhereInput, id: string) {
  const row = await prisma.fullRecordingArchive.findFirst({ where: { id, examId, candidate, expiresAt: { gt: new Date() }, exam: { recordingsDeletedAt: null } },
    select: { examId: true, candidateId: true, objectPath: true, byteSize: true } });
  return row && { ...row, byteSize: Number(row.byteSize) };
}

export function fullRecordingPlayback(track: Track) {
  const { id, examId, candidateId, memberName, channel, windowStart, windowEnd, expiresAt, ready } = track;
  const query = new URLSearchParams({ examId, candidateId, trackId: id });
  return { id, memberName, channel, windowStart, windowEnd, expiresAt, ready,
    videoUrl: track.objectPath && track.byteSize > 0 ? '/api/recordings/full?' + query : null };
}

export async function fullRecordingPreview(track: Track, candidate: Prisma.CandidateWhereInput) {
  const where = sourceScope(track.examId, candidate);
  const sessions = await prisma.clientSession.findMany({
    where: { examId: track.examId, candidateId: track.candidateId, candidate },
    select: { id: true, memberStudentId: true, memberName: true },
  });
  const belongs = (session: typeof sessions[number] | null) => fullRecordingTrackId(track.examId, track.candidateId, track.channel, session) === track.id;
  const sessionIds = sessions.filter(belongs).map(session => session.id);
  const unbound = belongs(null);
  if (!sessionIds.length && !unbound) return [];
  const rows = await prisma.mediaSegment.findMany({
    where: { ...where, fullRecording: true, candidateId: track.candidateId, channel: track.channel as MediaChannel, endedAt: { not: null },
      OR: [{ sessionId: { in: sessionIds } }, ...(unbound ? [{ sessionId: null }] : [])] },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], select: { id: true, startedAt: true, endedAt: true }
  });
  return rows.map(({ id, startedAt, endedAt }) => ({ id, channel: track.channel, startedAt, endedAt,
    objectPath: '/api/recordings/full?' + new URLSearchParams({ examId: track.examId, candidateId: track.candidateId, segmentId: id }) }));
}

function safePart(value: string) {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  let result = '', bytes = 0;
  for (const char of cleaned) {
    bytes += Buffer.byteLength(char);
    if (bytes > 210) break;
    result += char;
  }
  return result || '未命名';
}

export function fullRecordingFilename(track: Track) {
  const label = [track.examNumber, track.candidateName, track.memberName, channels[track.channel] || track.channel].filter(Boolean).join('-');
  return safePart(label) + '.mp4';
}

function recordingKey(file: File, archive: boolean) {
  const key = file.objectPath;
  if (!key || !file.candidateId || canonicalMediaObjectKey(key) !== key || isLocalRecordingStagingPath(key)
    || !Number.isSafeInteger(file.byteSize) || file.byteSize <= 0) throw new Error('Invalid recording file');
  const [examId, candidateId, basename, ...rest] = key.split('/');
  const name = archive ? /^full_[a-f0-9]{64}\.mp4$/ : /^stream_[a-f0-9]{64}\.mp4$/;
  if (examId !== file.examId || candidateId !== file.candidateId || rest.length || !name.test(basename || '')) throw new Error('Invalid recording file');
  return key;
}

async function openLocalRecording(directory: string, key: string, size: number) {
  const root = await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), directory || './uploads'));
  const filename = await realpath(path.join(root, key));
  if (!filename.startsWith(root + path.sep) || isLocalRecordingStagingPath(root) || isLocalRecordingStagingPath(filename)) throw new Error('Invalid recording path');
  const handle = await open(/* turbopackIgnore: true */ filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.size === size) return handle;
    throw new Error('Recording file is incomplete');
  } catch (error) { await handle.close(); throw error; }
}

export async function fullRecordingResponse(request: Request, file: File, archive: boolean, filename?: string) {
  const key = recordingKey(file, archive);
  const storage = await getStorageSettings();
  const headers = new Headers({ 'cache-control': 'private, no-store', 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' });
  if (filename) headers.set('content-disposition', attachmentDisposition(filename));
  // The track URL is stable across versions. Its underlying object is immutable.
  const etag = '"' + createHash('sha256').update(key).digest('base64url') + '"';
  headers.set('etag', etag);
  if (request.headers.get('if-none-match')?.split(',').some(value => value.trim().replace(/^W\//, '') === etag || value.trim() === '*')) {
    return new Response(null, { status: 304, headers });
  }
  if (request.headers.has('if-range') && request.headers.get('if-range') !== etag) {
    const next = new Headers(request.headers); next.delete('range');
    request = new Request(request, { headers: next });
  }
  if (storage.provider === 'S3') {
    let release: (() => void) | undefined;
    try {
      const response = await s3MediaResponse(storage, key, request, headers, cleanup => { release = cleanup; });
      if (!response.ok) return response;
      const size = response.status === 206 ? response.headers.get('content-range')?.split('/').at(-1) : response.headers.get('content-length');
      if (Number(size) !== file.byteSize) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Recording object is incomplete');
      }
      if (!response.body) return response;
      const held = holdAttachment(response, request.signal, release!, 90_000, 'idle');
      release = undefined;
      return held;
    } catch (error) {
      if (storageStatus(error) !== 404) throw error;
      // Older recordings may still exist in the local store after a storage migration.
    } finally { release?.(); }
  }
  const handle = await openLocalRecording(storage.localUploadDir, key, file.byteSize);
  let ownedByStream = false;
  try {
    const raw = request.method === 'HEAD' ? null : request.headers.get('range');
    const parsed = raw && rangeRequest(raw);
    const range = parsed && byteRange(parsed, file.byteSize);
    if (raw && !range) { headers.set('content-range', 'bytes */' + file.byteSize); return new Response(null, { status: 416, headers }); }
    const { start, end } = range || { start: 0, end: file.byteSize - 1 };
    if (range) headers.set('content-range', 'bytes ' + start + '-' + end + '/' + file.byteSize);
    headers.set('content-length', String(end - start + 1));
    if (request.method === 'HEAD') return new Response(null, { headers });
    const body = nodeReadableBody(handle.createReadStream({ start, end, signal: request.signal }));
    ownedByStream = true;
    return new Response(body, { status: range ? 206 : 200, headers });
  } finally { if (!ownedByStream) await handle.close(); }
}

export async function fullRecordingZipEntries(tracks: Track[]): Promise<StoredZipEntry[]> {
  const storage = await getStorageSettings();
  const names = new Set<string>();
  return tracks.map(track => {
    const key = recordingKey(track, true);
    const folder = safePart([track.examNumber, track.candidateName].filter(Boolean).join('-'));
    const filename = safePart([track.memberName, channels[track.channel] || track.channel].filter(Boolean).join('-'));
    let filenameInZip = folder + '/' + filename + '.mp4';
    for (let suffix = 2; names.has(filenameInZip.toLowerCase()); suffix++) filenameInZip = folder + '/' + filename + '-' + suffix + '.mp4';
    names.add(filenameInZip.toLowerCase());
    return { path: filenameInZip,
      size: track.byteSize, modifiedAt: track.windowEnd, open: async signal => {
        if (storage.provider === 'S3') return openS3ObjectStream(storage, key, signal);
        const handle = await openLocalRecording(storage.localUploadDir, key, track.byteSize);
        return handle.createReadStream({ signal });
      } };
  });
}
