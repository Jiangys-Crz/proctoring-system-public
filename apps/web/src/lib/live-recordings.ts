import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, lstat, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ffprobe from 'ffprobe-static';
import { prisma } from './db';
import { publicTestExamId } from './public-test';
import { deletionStorage, queueFileDeletion } from './file-deletion';
import { getStorageSettings, type StorageSettings } from './settings';
import { storeFile } from './storage';
import { EVIDENCE_WINDOW_MS } from './evidence-window';
import { incidentAlertsForSegments } from './recording-policy';
import { activeReactionStates } from './reaction-domain';
import { reactionStoredBytes } from './reaction-storage-budget';
import { withMediaSegmentWrite } from './media-segment-write';
import { RECORDING_RETENTION_MS } from './recording-retention-policy';
import type { LiveChannel } from './media-read-token';
import { getLiveRecordingPublisher, type LiveRecordingMode } from './media-recording-control';
import { processMedia } from './media-processing';

export const LIVE_RECORDING_RETENTION_MS = RECORDING_RETENTION_MS;
const INCIDENT_PROCESSING_GRACE_MS = 30_000;
const RECOVERY_IDLE_MS = 120_000;
const MAX_SEGMENT_BYTES = 2_147_483_647;
const run = promisify(execFile);
const mediaDirectory = /^([A-Za-z0-9_-]{1,128})_(DESKTOP_SCREEN|DESKTOP_CAMERA|MOBILE_CAMERA)$/;
const mediaFilename = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{6})\.mp4$/;
const modeDirectory = /^[01]{3}$/;

type ExamPolicy = { saveFullRecording: boolean; saveIncidentRecording: boolean; reactionEnabled: boolean; recordingsDeletedAt: Date | null };

export function liveRecordingMode(exam: ExamPolicy | null | undefined, channel: LiveChannel): LiveRecordingMode {
  if (!exam || exam.recordingsDeletedAt) return '000';
  return `${exam.saveFullRecording ? 1 : 0}${exam.saveIncidentRecording ? 1 : 0}${exam.reactionEnabled && channel !== 'MOBILE_CAMERA' ? 1 : 0}`;
}

export function liveRecordingDirectory() {
  const configured = process.env.LIVE_RECORDING_DIR;
  return configured && path.isAbsolute(configured) ? configured : null;
}

type Segment = {
  id: string;
  sessionId: string;
  channel: LiveChannel;
  mode: LiveRecordingMode;
  filename: string;
  size: number;
  startedAt: Date;
  endedAt: Date;
  duration: number;
};
type Owner = { examId: string; candidateId: string; exam: { recordingsDeletedAt: Date | null } };

export function liveSegmentTime(filename: string, durationText: string) {
  const match = mediaFilename.exec(filename);
  if (!match || !/^\d+(?:\.\d+)?\s*$/.test(durationText)) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5].slice(0, 3)}Z`;
  const startedAt = new Date(iso);
  const duration = Number(durationText);
  // The native target length is a minimum: sparse keyframes can produce long segments.
  const endedAt = new Date(+startedAt + Math.max(1, Math.round(duration * 1000)));
  if (!Number.isFinite(+startedAt) || startedAt.toISOString() !== iso || !(duration > 0) || !Number.isFinite(+endedAt)) return null;
  return { startedAt, endedAt, duration };
}

function missingFile(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

async function removeSegment(filename: string) {
  await unlink(filename).catch(missingFile);
  await unlink(`${filename}.complete`).catch(missingFile);
}

async function* spoolDirectories(root: string) {
  const spool = path.join(root, 'live');
  const list = (dir: string) => readdir(dir, { withFileTypes: true }).catch(error => { missingFile(error); return []; });
  for (const source of await list(spool)) {
    const match = source.isDirectory() && mediaDirectory.exec(source.name);
    if (!match) continue;
    const [, sessionId, channel] = match;
    const directory = path.join(spool, source.name);
    for (const entry of await list(directory)) {
      if (!entry.isDirectory() || !modeDirectory.test(entry.name) || entry.name === '000') continue;
      const dir = path.join(directory, entry.name);
      const files = await list(dir);
      yield { dir, source: source.name, sessionId, channel: channel as LiveChannel, mode: entry.name as LiveRecordingMode,
        names: new Set(files.filter(file => file.isFile()).map(file => file.name)) };
    }
  }
}

async function scanSpool(root: string, now: Date) {
  const segments: Segment[] = [];
  for await (const { dir, source, sessionId, channel, mode, names } of spoolDirectories(root)) {
    for (const mark of names) {
      if (!mark.endsWith('.complete')) continue;
      const name = mark.slice(0, -9);
      if (!mediaFilename.test(name)) continue;
      const filename = path.join(dir, name);
      const info = await lstat(filename).catch(missingFile);
      if (!info) { await unlink(filename + '.complete').catch(missingFile); continue; }
      if (!info.isFile()) continue;
      const marker = await readFile(filename + '.complete', 'utf8').catch(missingFile);
      if (marker === undefined) continue;
      const timing = liveSegmentTime(name, marker);
      if (!timing || !info.size || info.size > MAX_SEGMENT_BYTES) {
        // Preserve the bytes for recovery if a hook wrote a bad duration.
        await unlink(filename + '.complete').catch(missingFile);
        continue;
      }
      if (+timing.endedAt <= +now - LIVE_RECORDING_RETENTION_MS) {
        await removeSegment(filename);
        continue;
      }
      segments.push({
        id: `stream_${createHash('sha256').update(`${source}/${mode}/${name}`).digest('hex')}`,
        sessionId, channel, mode, filename, size: info.size, ...timing,
      });
    }
  }
  return segments.sort((a, b) => +a.endedAt - +b.endedAt);
}

async function probeClosedRecording(filename: string, size: number) {
  // Count decoded frames inside FFprobe. Returning one JSON object per frame
  // would exceed the upload validator's stdout limit on long native segments.
  const timeout = Math.max(120_000, Math.min(90 * 60_000, Math.ceil(size / (64 * 1024)) * 1000));
  const { stdout, stderr } = await processMedia(() => run(process.env.FFPROBE_PATH || ffprobe.path, [
    '-v', 'error', '-threads', '1', '-max_alloc', '67108864', '-protocol_whitelist', 'file',
    '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-select_streams', 'v:0',
    '-count_frames', '-show_entries', 'stream=nb_read_frames,width,height,duration:format=duration', '-of', 'json', filename,
  ], { timeout, maxBuffer: 64 * 1024, windowsHide: true }));
  if (stderr.trim()) return null;
  const result = JSON.parse(stdout) as {
    streams?: { nb_read_frames?: string; width?: number; height?: number; duration?: string }[];
    format?: { duration?: string };
  };
  const video = result.streams?.[0];
  if (!video?.width || !video.height || !(Number(video.nb_read_frames) > 0)) return null;
  const duration = Number(video.duration) || Number(result.format?.duration);
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

// Repair is scheduled independently so probing abandoned files never holds up
// the normal marker-based importer. A cursor bounds decoder work per pass
// without letting a damaged early file starve later streams.
export async function recoverLiveRecordingMarkers(root: string, now = new Date(), cursor = '',
  getPublisher = getLiveRecordingPublisher) {
  const pending = [];
  for await (const { dir, source, sessionId, channel, names } of spoolDirectories(root)) {
    for (const name of names) {
      const filename = path.join(dir, name);
      if (/\.mp4\.complete\.(?:\d+|recovery-[a-f0-9-]+)$/.test(name)) {
        const info = await lstat(filename).catch(missingFile);
        if (info && info.mtimeMs < +now - LIVE_RECORDING_RETENTION_MS) await unlink(filename).catch(missingFile);
      } else if (mediaFilename.test(name) && !names.has(name + '.complete')) {
        const info = await lstat(filename).catch(missingFile);
        if (info?.isFile() && info.mtimeMs <= +now - RECOVERY_IDLE_MS) pending.push({ filename, source, sessionId, channel, info });
      }
    }
  }
  if (!pending.length) return '';
  pending.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
  const after = pending.findIndex(p => p.filename > cursor);
  const start = Math.max(0, after);
  let last = '';
  const publishers = new Map<string, Awaited<ReturnType<typeof getPublisher>> | null>();
  for (let i = 0; i < Math.min(pending.length, 4); i++) {
    const { filename, info, sessionId, channel, source } = pending[(start + i) % pending.length];
    last = filename;
    if (!publishers.has(source)) {
      publishers.set(source, await getPublisher(sessionId, channel).catch(() => null));
    }
    const publisher = publishers.get(source);
    if (!publisher) continue;
    // A stalled current segment can appear unchanged for minutes. Only an
    // exact offline path or a later publisher generation proves closure.
    const since = Date.parse(publisher.since || '');
    if (publisher.ready && !(info.mtimeMs + 2000 < since && since <= +now)) continue;
    if (info.mtimeMs <= +now - LIVE_RECORDING_RETENTION_MS) {
      const current = await lstat(filename).catch(missingFile);
      if (current?.dev === info.dev && current.ino === info.ino && current.size === info.size && current.mtimeMs === info.mtimeMs
        && !await lstat(filename + '.complete').catch(missingFile)) await removeSegment(filename);
      continue;
    }
    if (!info.size || info.size > MAX_SEGMENT_BYTES) continue;
    const duration = await probeClosedRecording(filename, info.size).catch(() => null);
    if (!duration || !liveSegmentTime(path.basename(filename), String(duration))) continue;
    const current = await lstat(filename).catch(missingFile);
    if (!current?.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size || current.mtimeMs !== info.mtimeMs) continue;
    const marker = filename + '.complete', temporary = marker + '.recovery-' + randomUUID();
    try {
      await writeFile(temporary, String(duration) + '\n', { flag: 'wx', mode: 0o644 });
      // Publish a complete marker atomically, preserving a late native callback.
      await link(temporary, marker).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    } finally { await unlink(temporary).catch(missingFile); }
  }
  return last;
}

async function keepSegment(segment: Segment, owner: Owner, incidentIds: string[], settings: StorageSettings) {
  const { examId, candidateId } = owner;
  const fullRecording = segment.mode[0] === '1';
  const reaction = segment.mode[2] === '1';
  const incidentRecording = segment.mode[1] === '1';
  const stored = await storeFile({ filename: segment.filename, size: segment.size }, {
    prefix: `${examId}/${candidateId}`, filename: `${segment.id}.mp4`, contentType: 'video/mp4', stableName: true, immutable: true,
  }, settings);

  return withMediaSegmentWrite(async tx => {
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
    if (await tx.mediaSegment.findUnique({ where: { id: segment.id }, select: { id: true } })) return true;
    const exam = await tx.exam.findUnique({ where: { id: examId }, select: {
      recordingsDeletedAt: true, reactionConfig: { select: { maxStorageBytes: true } },
    } });
    const incident = incidentIds.length > 0 && Boolean(await tx.alert.findFirst({
      where: { id: { in: incidentIds }, evidenceDeletedAt: null }, select: { id: true },
    }));
    const reactionCache = reaction && !fullRecording && !incident;
    if (!exam || exam.recordingsDeletedAt || !fullRecording && !reaction && !incident || reactionCache && (!exam.reactionConfig
      || await reactionStoredBytes(tx, examId) + BigInt(segment.size) > exam.reactionConfig.maxStorageBytes)) {
      await queueFileDeletion(tx, { kind: 'MEDIA', examId, objectPath: stored.objectPath, storage: deletionStorage(settings), requestedById: 'live-recording' });
      return true;
    }
    await tx.mediaSegment.create({ data: {
      id: segment.id, examId, candidateId, sessionId: segment.sessionId, channel: segment.channel,
      objectPath: stored.objectPath, byteSize: segment.size, durationSeconds: segment.duration, validatedAt: new Date(),
      startedAt: segment.startedAt, endedAt: segment.endedAt,
      fullRecording, incidentRecording, reactionCache, liveRecordingExpiresAt: new Date(+segment.endedAt + LIVE_RECORDING_RETENTION_MS),
      // MediaMTX names segments on the media server's shared wall clock.
      clockOffsetMs: 0, clockUncertaintyMs: 0,
    } });
    if (!reaction) return true;
    const pending = await tx.reaction.findMany({ where: {
      examId, candidateId, status: { in: activeReactionStates }, windowStart: { lt: segment.endedAt },
      AND: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      OR: [{ windowEnd: null }, { windowEnd: { gt: segment.startedAt } }],
    }, select: { id: true } });
    if (pending.length) await tx.reactionSegment.createMany({ data: pending.map(({ id }) => ({ reactionId: id, segmentId: segment.id })), skipDuplicates: true });
    return true;
  });
}

export async function ingestLiveRecordings(root: string, now = new Date()) {
  const segments = await scanSpool(root, now);
  if (!segments.length) return;
  const [settings, testExamId] = await Promise.all([getStorageSettings(), publicTestExamId()]);
  for (let offset = 0; offset < segments.length; offset += 200) {
    const batch = segments.slice(offset, offset + 200);
    const incidentInputs = batch.filter(segment => segment.mode[0] === '0' && segment.mode[1] === '1');
    const [owners, existing, incidents] = await Promise.all([
      prisma.clientSession.findMany({
        where: { id: { in: [...new Set(batch.map(segment => segment.sessionId))] } },
        select: { id: true, examId: true, candidateId: true, exam: { select: { recordingsDeletedAt: true } } },
      }),
      prisma.mediaSegment.findMany({ where: { id: { in: batch.map(segment => segment.id) } }, select: { id: true } }),
      incidentAlertsForSegments(prisma, incidentInputs, 'all'),
    ]);
    const bySession = new Map(owners.map(owner => [owner.id, owner]));
    const committed = new Set(existing.map(row => row.id));
    for (let start = 0; start < batch.length; start += 6) {
      const results = await Promise.allSettled(batch.slice(start, start + 6).map(async segment => {
        const owner = bySession.get(segment.sessionId);
        if (owner && owner.examId !== testExamId && !owner.exam.recordingsDeletedAt && !committed.has(segment.id)) {
          const matching = incidents.get(segment.id) ?? [];
          const kept = (segment.mode[0] === '1' || segment.mode[2] === '1' || matching.length > 0)
            && await keepSegment(segment, owner, matching, settings);
          if (!kept && +now < +segment.endedAt + EVIDENCE_WINDOW_MS + INCIDENT_PROCESSING_GRACE_MS) return;
        }
        await removeSegment(segment.filename);
      }));
      if (results.some(result => result.status === 'rejected' && (result.reason as NodeJS.ErrnoException)?.code !== 'ENOENT')) {
        console.error('[live recording] one or more segments could not be catalogued and will retry');
      }
    }
  }
}
