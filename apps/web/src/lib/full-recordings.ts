import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { recordingPlaybackParts, type RecordingSegment } from './recording-playback';
import { getStorageSettings } from './settings';
import { isLocalRecordingStagingPath } from './storage';
import { openS3ObjectStream } from './s3-object-stream';
import { type StoredZipEntry } from './stored-zip';

function fullRecordingWhere(examId: string, candidate: Prisma.CandidateWhereInput, segmentId?: string): Prisma.MediaSegmentWhereInput {
  return { examId, candidate, id: { startsWith: 'stream_', ...(segmentId ? { equals: segmentId } : {}) },
    fullRecording: true, deletedAt: null, liveRecordingExpiresAt: { gt: new Date() } };
}

export function countFullRecordings(examId: string, candidate: Prisma.CandidateWhereInput) {
  return prisma.mediaSegment.count({ where: fullRecordingWhere(examId, candidate) });
}

export function fullRecordingFile(examId: string, candidate: Prisma.CandidateWhereInput, segmentId: string) {
  return prisma.mediaSegment.findFirst({
    where: fullRecordingWhere(examId, candidate, segmentId), select: { objectPath: true },
  });
}

export function fullRecordingSources(examId: string, candidate: Prisma.CandidateWhereInput) {
  return prisma.mediaSegment.findMany({
    where: fullRecordingWhere(examId, candidate),
    orderBy: [{ candidateId: 'asc' }, { sessionId: 'asc' }, { channel: 'asc' }, { startedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, examId: true, sessionId: true, candidateId: true, channel: true, objectPath: true, byteSize: true,
      startedAt: true, endedAt: true, liveRecordingExpiresAt: true,
      candidate: { select: { examNumber: true, name: true, teamName: true } },
      session: { select: { startedAt: true, endedAt: true, memberName: true } },
    },
  });
}

type Source = Awaited<ReturnType<typeof fullRecordingSources>>[number];

type Track = { id: string; candidateId: string | null; candidate: Source['candidate']; memberName: string | null; channel: string;
  windowStart: string; windowEnd: string; expiresAt: string | null; sources: Source[] };

function recordingTracks(sources: Source[]) {
  const tracks = new Map<string, Track>();
  for (const source of sources) {
    if (!source.endedAt || source.endedAt <= source.startedAt) continue;
    const id = `${source.candidateId}/${source.sessionId || 'session'}/${source.channel}`;
    const start = new Date(Math.min(+source.startedAt, +(source.session?.startedAt ?? source.startedAt))).toISOString();
    const end = new Date(Math.max(+source.endedAt, +(source.session?.endedAt ?? source.endedAt))).toISOString();
    const expires = source.liveRecordingExpiresAt?.toISOString() ?? null;
    const track = tracks.get(id);
    if (!track) {
      tracks.set(id, { id, candidateId: source.candidateId, candidate: source.candidate, memberName: source.session?.memberName ?? null,
        channel: source.channel, windowStart: start, windowEnd: end, expiresAt: expires, sources: [source] });
      continue;
    }
    track.sources.push(source);
    if (start < track.windowStart) track.windowStart = start;
    if (end > track.windowEnd) track.windowEnd = end;
    if (expires && (!track.expiresAt || expires < track.expiresAt)) track.expiresAt = expires;
  }
  return [...tracks.values()];
}

function segmentDto(source: Source, objectPath: string): RecordingSegment {
  return { id: source.id, channel: source.channel, startedAt: source.startedAt.toISOString(), endedAt: source.endedAt?.toISOString() || null, objectPath };
}

export function fullRecordingPlayback(sources: Source[]) {
  return recordingTracks(sources).map(({ sources: rows, candidateId: _candidateId, candidate: _candidate, ...track }) => ({
    ...track,
    // Sign recording files as they are opened. Full sessions can outlive the
    // normal storage URL TTL long before viewers reach the later clips.
    segments: rows.map(row => segmentDto(row, `/api/recordings/full?${new URLSearchParams({ examId: row.examId, candidateId: row.candidateId || '', segmentId: row.id })}`)),
  }));
}

function safePart(value: string) {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 70);
  return cleaned || '未命名';
}

export async function fullRecordingZipEntries(sources: Source[]): Promise<StoredZipEntry[]> {
  const storage = await getStorageSettings();
  const root = storage.provider === 'LOCAL'
    ? await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), storage.localUploadDir || './uploads')) : null;
  if (root && isLocalRecordingStagingPath(root)) throw new Error('Invalid recording store');
  const entries: StoredZipEntry[] = [];
  const manifest = [];
  for (const track of recordingTracks(sources)) {
    const name = track.candidate?.teamName || track.candidate?.name || '考生';
    const folder = `${safePart(track.candidate?.examNumber || '')}-${safePart(name)}/${track.id.split('/').map(safePart).join('/')}`;
    const media = [];
    for (const [index, row] of track.sources.entries()) {
      const key = row.objectPath;
      if (!row.candidateId || !key.startsWith(`${row.examId}/${row.candidateId}/`) || !/^stream_[a-f0-9]{64}\.mp4$/.test(key.split('/').at(-1) || '')
        || key.split('/').length !== 3 || isLocalRecordingStagingPath(key) || row.byteSize <= 0) throw new Error('Invalid recording source');
      const filename = `${folder}/${String(index + 1).padStart(5, '0')}-${row.startedAt.toISOString().replaceAll(':', '-')}.mp4`;
      entries.push({ path: filename, size: row.byteSize, modifiedAt: row.startedAt, open: async signal => {
        if (!root) return openS3ObjectStream(storage, key, signal);
        const resolved = await realpath(path.join(root, key));
        if (!resolved.startsWith(`${root}${path.sep}`) || isLocalRecordingStagingPath(resolved)) throw new Error('Invalid recording path');
        return createReadStream(/* turbopackIgnore: true */ resolved, { signal });
      } });
      media.push(segmentDto(row, filename));
    }
    manifest.push({ examNumber: track.candidate?.examNumber, candidate: name, member: track.memberName, channel: track.channel,
      windowStart: track.windowStart, windowEnd: track.windowEnd,
      timeline: recordingPlaybackParts(media, track.windowStart, track.windowEnd).map(part => ({
        start: new Date(part.start).toISOString(), end: new Date(part.end).toISOString(),
        ...(part.segment ? { file: part.segment.objectPath, offsetSeconds: (part.start - Date.parse(part.segment.startedAt)) / 1000 } : { file: null, note: '无录制画面' }),
      })),
    });
  }
  if (!entries.length) return [];
  const manifestFile = Buffer.from(JSON.stringify(manifest, null, 2));
  return [{ path: '录像时间线.json', size: manifestFile.length, modifiedAt: new Date(), open: async () => Readable.from([manifestFile]) }, ...entries];
}
