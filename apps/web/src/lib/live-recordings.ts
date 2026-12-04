import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { link, lstat, open, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ffprobe from 'ffprobe-static';
import { prisma } from './db';
import { publicTestExamId } from './public-test';
import { deletionStorage, fileDeletionId, objectHash, queueFileDeletion } from './file-deletion';
import { getStorageSettings, type StorageSettings } from './settings';
import { storeFile } from './storage';
import { EVIDENCE_WINDOW_MS } from './evidence-window';
import { incidentAlertsForSegments } from './recording-policy';
import { activeReactionStates } from './reaction-domain';
import { reactionStoredBytes } from './reaction-storage-budget';
import { withMediaSegmentWrite } from './media-segment-write';
import { RECORDING_RETENTION_MS } from './recording-retention-policy';
import type { LiveChannel } from './media-read-token';
export { liveRecordingMode } from './live-recording-mode';
import { getLiveRecordingPublisher, type LiveRecordingMode } from './media-recording-control';
import { processMedia } from './media-processing';
import { nativeRecordingTimeMs, readNativeRecordingClock, type NativeRecordingClock } from './native-recording-clock';

export const LIVE_RECORDING_RETENTION_MS = RECORDING_RETENTION_MS;
const INCIDENT_PROCESSING_GRACE_MS = 30_000;
const RECOVERY_IDLE_MS = 120_000;
const MAX_SEGMENT_BYTES = 2_147_483_647;
const run = promisify(execFile);
const mediaDirectory = /^([A-Za-z0-9_-]{1,128})_(DESKTOP_SCREEN|DESKTOP_CAMERA|MOBILE_CAMERA)$/;
const mediaFilename = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{6})\.mp4$/;
const modeDirectory = /^[01]{3}$/;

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

async function listDirectory(directory: string) {
  return readdir(directory, { withFileTypes: true }).catch(error => { missingFile(error); return []; });
}

async function spoolSources(root: string) {
  const sources = [];
  const spool = path.join(root, 'live');
  for (const source of await listDirectory(spool)) {
    const match = source.isDirectory() && mediaDirectory.exec(source.name);
    if (!match) continue;
    const dir = path.join(spool, source.name);
    sources.push({ dir, source: source.name, sessionId: match[1], channel: match[2] as LiveChannel });
  }
  return sources;
}

async function* spoolModes(source: { dir: string; entries: Awaited<ReturnType<typeof listDirectory>> }) {
  for (const entry of source.entries) {
    if (!entry.isDirectory() || !modeDirectory.test(entry.name) || entry.name === '000') continue;
    const dir = path.join(source.dir, entry.name);
    const files = await listDirectory(dir);
    yield { dir, mode: entry.name as LiveRecordingMode, names: new Set(files.filter(file => file.isFile()).map(file => file.name)) };
  }
}

const clockName = /^\.clock-[a-f0-9]{32}(?:\.tmp-[a-f0-9-]{36})?$/;

async function readClockAnchor(filename: string, now: Date) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 64) throw new Error('Invalid recording clock anchor');
    const value = await handle.readFile('utf8');
    const match = /^(-?\d{1,16}) (-?\d{1,20})\n$/.exec(value);
    if (!match) throw new Error('Invalid recording clock anchor');
    // One timestamp update per day keeps recently stopped long-running publishers
    // eligible for a full retention period of delayed completions.
    if (info.mtimeMs < +now - 86400_000) await handle.utimes(now, now);
    return { wallMs: Number(match[1]), dtsNs: BigInt(match[2]) };
  } finally { await handle.close(); }
}

type NativeSegment = { segment: Segment; clock: NativeRecordingClock };

async function clockAnchor(directory: string, first: NativeSegment, now: Date) {
  const { segment, clock } = first;
  if (!/^[a-f0-9]{32}$/.test(clock.streamId)) throw new Error('Invalid recording stream ID');
  const filename = path.join(directory, '.clock-' + clock.streamId);
  const existing = await readClockAnchor(filename, now).catch(missingFile);
  if (existing !== undefined) return existing;
  // Use the filename wall time of the earliest available encoded sample. Once
  // published, the same anchor also maps earlier arrivals recovered from disk.
  const anchor = { wallMs: +segment.startedAt, dtsNs: clock.dtsNs };
  const temporary = filename + '.tmp-' + randomUUID();
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(`${anchor.wallMs} ${anchor.dtsNs}\n`); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temporary, filename); return anchor; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return await readClockAnchor(filename, now);
    }
  } finally { await unlink(temporary).catch(missingFile); }
}

type CompletedMetadata = {
  media: Stats; marker: Stats; clock: NativeRecordingClock;
  timing: NonNullable<ReturnType<typeof liveSegmentTime>>;
};
export type LiveRecordingScanCache = Map<string, CompletedMetadata>;

function sameVersion(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

async function completedMetadata(filename: string, name: string, media: Stats, cache?: LiveRecordingScanCache) {
  const markerName = filename + '.complete';
  const marker = cache ? await lstat(markerName).catch(missingFile) : undefined;
  if (cache && !marker?.isFile()) return;
  const hit = cache?.get(filename);
  if (marker && hit && sameVersion(hit.media, media) && sameVersion(hit.marker, marker)) return hit;
  const value = await readFile(markerName, 'utf8').catch(missingFile);
  if (value === undefined) return;
  const timing = liveSegmentTime(name, value);
  if (!timing || !media.size || media.size > MAX_SEGMENT_BYTES) {
    await unlink(markerName).catch(missingFile);
    return;
  }
  let clock;
  try { clock = await readNativeRecordingClock(filename); }
  catch { console.error('[live recording] native clock read failed; source retained for retry'); return; }
  if (cache && marker && clock) {
    // Only incident-only segments wait on disk across successive polls. The
    // durable anchor is always re-read separately and errors never enter this cache.
    if (cache.size >= 8192 && !hit) cache.delete(cache.keys().next().value!);
    cache.set(filename, { media, marker, clock, timing });
  }
  return { clock, timing };
}

async function scanSpoolSource(source: Awaited<ReturnType<typeof spoolSources>>[number], now: Date, cache?: LiveRecordingScanCache) {
  const resolved: Segment[] = [];
  const groups = new Map<string, NativeSegment[]>();
  for await (const { dir, mode, names } of spoolModes({ dir: source.dir, entries: await listDirectory(source.dir) })) {
    for (const mark of names) {
      if (!mark.endsWith('.complete')) continue;
      const name = mark.slice(0, -9);
      if (!mediaFilename.test(name)) continue;
      const filename = path.join(dir, name);
      const info = await lstat(filename).catch(missingFile);
      if (!info) { await unlink(filename + '.complete').catch(missingFile); continue; }
      if (!info.isFile()) continue;
      const metadata = await completedMetadata(filename, name, info, (mode === '010' || mode === '011') ? cache : undefined);
      if (!metadata) continue;
      const { clock, timing } = metadata;
      const segment = {
        id: `stream_${createHash('sha256').update(`${source.source}/${mode}/${name}`).digest('hex')}`,
        sessionId: source.sessionId, channel: source.channel, mode, filename, size: info.size, ...timing,
      };
      if (!clock) { resolved.push(segment); continue; }
      const group = groups.get(clock.streamId) ?? [];
      group.push({ segment, clock });
      groups.set(clock.streamId, group);
    }
  }
  for (const group of groups.values()) {
    const first = group.reduce((a, b) => a.clock.segmentNumber < b.clock.segmentNumber ||
      (a.clock.segmentNumber === b.clock.segmentNumber && a.clock.dtsNs <= b.clock.dtsNs) ? a : b);
    try {
      const anchor = await clockAnchor(source.dir, first, now);
      for (const { segment, clock } of group) {
        const start = nativeRecordingTimeMs(anchor.wallMs, anchor.dtsNs, clock.dtsNs);
        const duration = +segment.endedAt - +segment.startedAt;
        segment.startedAt = new Date(start);
        segment.endedAt = new Date(start + duration);
        if (!Number.isFinite(+segment.startedAt) || !Number.isFinite(+segment.endedAt)) throw new Error('Invalid recording segment time');
      }
      for (const item of group) resolved.push(item.segment);
    } catch { console.error('[live recording] native clock anchor unavailable; source retained for retry'); }
  }
  const retained = [];
  for (const segment of resolved) {
    if (+segment.endedAt <= +now - LIVE_RECORDING_RETENTION_MS) await removeSegment(segment.filename);
    else retained.push(segment);
  }
  return retained;
}

export async function scanLiveRecordingSpool(root: string, now: Date, cache?: LiveRecordingScanCache) {
  const segments: Segment[] = [];
  const sources = await spoolSources(root);
  // Group all modes for one source before anchoring its native clock. Different
  // sources share neither timelines nor files and can be scanned independently.
  let failed = 0;
  for (let i = 0; i < sources.length; i += 8) {
    const scanned = await Promise.allSettled(sources.slice(i, i + 8).map(source => scanSpoolSource(source, now, cache)));
    for (const result of scanned) {
      if (result.status === 'rejected') failed++;
      else for (const segment of result.value) segments.push(segment);
    }
  }
  if (failed) console.error(`[live recording] will retry ${failed} unavailable spool sources`);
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
  let failed = 0;
  for (const { dir: sourceDir, source, sessionId, channel } of await spoolSources(root)) {
    try {
      const entries = await listDirectory(sourceDir);
      let hasMedia = false;
      for await (const { dir, names } of spoolModes({ dir: sourceDir, entries })) {
        for (const name of names) {
          const filename = path.join(dir, name);
          if (/\.mp4\.complete\.(?:\d+|recovery-[a-f0-9-]+)$/.test(name)) {
            const info = await lstat(filename).catch(missingFile);
            if (info && info.mtimeMs < +now - LIVE_RECORDING_RETENTION_MS) await unlink(filename).catch(missingFile);
          } else if (mediaFilename.test(name)) {
            hasMedia = true;
            if (!names.has(name + '.complete')) {
              const info = await lstat(filename).catch(missingFile);
              if (info?.isFile() && info.mtimeMs <= +now - RECOVERY_IDLE_MS) pending.push({ filename, source, sessionId, channel, info, anchor: false });
            }
          }
        }
      }
      if (!hasMedia) for (const entry of entries) {
        if (!entry.isFile() || !clockName.test(entry.name)) continue;
        const filename = path.join(sourceDir, entry.name);
        const info = await lstat(filename).catch(missingFile);
        if (info?.isFile() && info.mtimeMs < +now - LIVE_RECORDING_RETENTION_MS) pending.push({ filename, source, sessionId, channel, info, anchor: true });
      }
    } catch { failed++; }
  }
  if (failed) console.error(`[live recording] will retry recovery of ${failed} unavailable spool sources`);
  if (!pending.length) return '';
  pending.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
  const after = pending.findIndex(p => p.filename > cursor);
  const start = Math.max(0, after);
  let last = '';
  const publishers = new Map<string, Awaited<ReturnType<typeof getPublisher>> | null>();
  for (let i = 0; i < Math.min(pending.length, 4); i++) {
    const { filename, info, sessionId, channel, source, anchor } = pending[(start + i) % pending.length];
    last = filename;
    if (!publishers.has(source)) {
      publishers.set(source, await getPublisher(sessionId, channel).catch(() => null));
    }
    const publisher = publishers.get(source);
    if (!publisher) continue;
    if (anchor) {
      if (publisher.ready) continue;
      const current = await lstat(filename).catch(missingFile);
      if (current?.isFile() && current.dev === info.dev && current.ino === info.ino && current.mtimeMs === info.mtimeMs) {
        await unlink(filename).catch(missingFile);
      }
      continue;
    }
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

type OrphanState = { completedAt: Date | null; attempts: number };
type StagedSegment = { segment: Segment; candidateId: string; objectPath: string; orphanId: string; stored: boolean; before?: OrphanState };

function awaitingIncident(segment: Segment, now: Date) {
  return segment.mode[1] === '1' && +now < +segment.endedAt + EVIDENCE_WINDOW_MS + INCIDENT_PROCESSING_GRACE_MS;
}

// Physical cleanup happens outside the catalogue transaction. A completed job
// predating publication is safe. If a claim completed while storage was being
// written, a fresh publication must occur on the next pass.
function orphanChanged(before?: OrphanState, after?: OrphanState) {
  if (!after) return Boolean(before);
  return !after.completedAt || !before?.completedAt || +after.completedAt !== +before.completedAt || after.attempts !== before.attempts;
}

async function linkPendingReactions(tx: Prisma.TransactionClient, examId: string, stored: StagedSegment[]) {
  const eligible = stored.filter(({ segment }) => segment.mode[2] === '1');
  if (!eligible.length) return;
  const pending = await tx.reaction.findMany({ where: {
    examId, status: { in: activeReactionStates }, AND: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    OR: eligible.map(({ candidateId, segment }) => ({ candidateId, windowStart: { lt: segment.endedAt },
      OR: [{ windowEnd: null }, { windowEnd: { gt: segment.startedAt } }],
    })),
  }, select: { id: true, candidateId: true, windowStart: true, windowEnd: true } });
  const links = eligible.flatMap(({ candidateId, segment }) => pending.filter(reaction =>
    reaction.candidateId === candidateId && reaction.windowStart < segment.endedAt
    && (!reaction.windowEnd || reaction.windowEnd > segment.startedAt)
  ).map(({ id }) => ({ reactionId: id, segmentId: segment.id })));
  if (links.length) await tx.reactionSegment.createMany({ data: links, skipDuplicates: true });
}

async function commitSegments(examId: string, batch: StagedSegment[], settings: StorageSettings, now: Date) {
  return withMediaSegmentWrite(async tx => {
    const retry = new Set<string>();
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
    const existing = await tx.mediaSegment.findMany({ where: { id: { in: batch.map(({ segment }) => segment.id) } }, select: { id: true, deletedAt: true } });
    const committed = new Set(existing.filter(row => !row.deletedAt).map(row => row.id));
    const publishing = batch.filter(({ segment }) => !committed.has(segment.id));
    if (!publishing.length) return retry;
    const jobs = await tx.fileDeletionJob.findMany({ where: { id: { in: publishing.map(row => row.orphanId) } },
      select: { id: true, completedAt: true, attempts: true } });
    const orphans = new Map(jobs.map(job => [job.id, job]));
    const fresh = publishing.filter(row => {
      if (!orphanChanged(row.before, orphans.get(row.orphanId))) return true;
      retry.add(row.segment.id);
      return false;
    });
    if (!fresh.length) return retry;

    // A worker that published storage late must not revive an object already
    // handed to the deletion worker. That worker may already be deleting it.
    const retired = new Set(existing.filter(row => row.deletedAt).map(row => row.id));
    const deletions = await tx.fileDeletionJob.findMany({ where: { kind: 'MEDIA', examId,
      objectHash: { in: fresh.map(row => objectHash(row.objectPath)) } }, select: { objectPath: true } });
    const withdrawn = new Set(deletions.map(row => row.objectPath));
    const exam = await tx.exam.findUnique({ where: { id: examId }, select: {
      recordingsDeletedAt: true, reactionConfig: { select: { maxStorageBytes: true } },
    } });
    const sessions = await tx.clientSession.findMany({ where: { examId, id: { in: fresh.map(({ segment }) => segment.sessionId) } },
      select: { id: true, candidateId: true } });
    const owners = new Map(sessions.map(row => [row.id, row.candidateId]));
    const incidentRows = fresh.filter(({ segment }) => segment.mode[0] === '0' && segment.mode[1] === '1');
    const incidents = await incidentAlertsForSegments(tx, incidentRows.map(row => row.segment), 'first');
    const storage = deletionStorage(settings);
    const unwritten = fresh.filter(row => !row.stored).map(row => objectHash('live-recording-spool:' + row.orphanId));
    const priorTemporary = unwritten.length ? await tx.fileDeletionJob.findMany({ where: { id: { in: unwritten } }, select: { id: true } }) : [];
    const priorObjects = new Set(priorTemporary.map(job => job.id));
    const temporary: Prisma.FileDeletionJobCreateManyInput[] = [];
    const finishedTemporary: string[] = [];
    const accepted: StagedSegment[] = [];
    const records: Prisma.MediaSegmentCreateManyInput[] = [];
    let quotaBytes: bigint | undefined;
    for (const item of fresh) {
      const { segment, objectPath, candidateId } = item;
      const fullRecording = segment.mode[0] === '1';
      const incident = incidents.has(segment.id);
      const reaction = segment.mode[2] === '1';
      const reactionCache = reaction && !fullRecording && !incident;
      const eligible = !retired.has(segment.id) && !withdrawn.has(objectPath) && exam && !exam.recordingsDeletedAt
        && owners.get(segment.sessionId) === candidateId;
      let keep = Boolean(eligible && (fullRecording || incident || reaction));
      if (keep && reactionCache) {
        // Everyone shares the same locked budget. Charge accepted siblings in
        // memory so a burst needs one exact usage query and cannot oversubscribe.
        const limit = exam?.reactionConfig?.maxStorageBytes;
        if (limit === undefined) keep = false;
        else {
          quotaBytes ??= await reactionStoredBytes(tx, examId);
          keep = quotaBytes + BigInt(segment.size) <= limit;
          if (keep && item.stored && segment.channel !== 'MOBILE_CAMERA') quotaBytes += BigInt(segment.size);
        }
      }
      // A final negative preflight reaches this lock without uploading video.
      // If an alert or quota appeared in the meantime, publish on the next poll.
      if (!item.stored && keep) { retry.add(segment.id); continue; }
      const temporaryId = objectHash('live-recording-spool:' + item.orphanId);
      if (segment.mode === '010' || segment.mode === '011') {
        if (!keep && eligible && awaitingIncident(segment, now)) {
          retry.add(segment.id);
          // The storage write won the race with a quota or alert change. Keep
          // the source available for late evidence. If the source or process
          // disappears, remove the unreferenced object after its useful lifetime.
          temporary.push({ id: temporaryId, examId, objectPath, objectHash: objectHash(objectPath), storage,
            kind: 'ORPHAN_MEDIA', requestedById: 'live-recording-spool', nextAttemptAt: new Date(+segment.endedAt + LIVE_RECORDING_RETENTION_MS) });
          continue;
        }
        finishedTemporary.push(temporaryId);
      }
      if (!keep) {
        if (item.stored || priorObjects.has(temporaryId)) {
          await queueFileDeletion(tx, { kind: 'MEDIA', examId, objectPath, storage, requestedById: 'live-recording' }, true);
        }
        continue;
      }
      accepted.push(item);
      records.push({
        id: segment.id, examId, candidateId, sessionId: segment.sessionId, channel: segment.channel,
        objectPath, byteSize: segment.size, durationSeconds: segment.duration, validatedAt: new Date(),
        startedAt: segment.startedAt, endedAt: segment.endedAt, fullRecording, incidentRecording: segment.mode[1] === '1',
        reactionCache, liveRecordingExpiresAt: new Date(+segment.endedAt + LIVE_RECORDING_RETENTION_MS),
        clockOffsetMs: 0, clockUncertaintyMs: 0,
      });
    }
    if (temporary.length) await tx.fileDeletionJob.createMany({ data: temporary, skipDuplicates: true });
    if (finishedTemporary.length) await tx.fileDeletionJob.deleteMany({ where: { id: { in: finishedTemporary } } });
    if (records.length) {
      await tx.mediaSegment.createMany({ data: records });
      await linkPendingReactions(tx, examId, accepted);
    }
    return retry;
  });
}

export async function ingestLiveRecordings(root: string, now = new Date(), cache?: LiveRecordingScanCache) {
  const segments = await scanLiveRecordingSpool(root, now, cache);
  if (!segments.length) return;
  const [settings, testExamId] = await Promise.all([getStorageSettings(), publicTestExamId()]);
  let failedFiles = 0, failedBatches = 0;
  const storage = deletionStorage(settings);
  const available = new Map<string, bigint>();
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
    const orphanIds = new Map<string, string>();
    const quotaNeeded = new Set<string>();
    for (const segment of batch) {
      const owner = bySession.get(segment.sessionId);
      if (!owner || owner.examId === testExamId || owner.exam.recordingsDeletedAt || committed.has(segment.id)) continue;
      if (segment.mode === '010' && !incidents.has(segment.id) && awaitingIncident(segment, now)) continue;
      const key = `${owner.examId}/${owner.candidateId}/${segment.id}.mp4`;
      orphanIds.set(segment.id, fileDeletionId('ORPHAN_MEDIA', key, storage));
      if (segment.mode === '011' && !incidents.has(segment.id) && !available.has(owner.examId)) quotaNeeded.add(owner.examId);
    }
    // This estimate can defer a storage write for one poll. Only the locked
    // exact quota in commitSegments can admit a Reaction cache segment.
    if (quotaNeeded.size) {
      const configs = await prisma.reactionConfig.findMany({ where: { examId: { in: [...quotaNeeded] } },
        select: { examId: true, maxStorageBytes: true } });
      for (const examId of quotaNeeded) available.set(examId, 0n);
      for (const config of configs) if (config.maxStorageBytes > 0n) {
        available.set(config.examId, config.maxStorageBytes - await reactionStoredBytes(prisma, config.examId));
      }
    }
    const deletes = orphanIds.size ? await prisma.fileDeletionJob.findMany({ where: { id: { in: [...orphanIds.values()] } },
      select: { id: true, completedAt: true, attempts: true } }) : [];
    const beforeUpload = new Map(deletes.map(job => [job.id, job]));
    // Storage uses six independent transfers. Bound database batches separately
    // to amortize the shared exam lock without holding it during file I/O.
    for (let start = 0; start < batch.length; start += 32) {
      const slice = batch.slice(start, start + 32);
      const staged = new Map<string, StagedSegment[]>();
      for (let i = 0; i < slice.length; i += 6) {
        const results = await Promise.allSettled(slice.slice(i, i + 6).map(async segment => {
          const owner = bySession.get(segment.sessionId);
          if (owner && owner.examId !== testExamId && !owner.exam.recordingsDeletedAt && !committed.has(segment.id)) {
            const { examId, candidateId } = owner;
            const incident = incidents.has(segment.id);
            const wait = awaitingIncident(segment, now);
            const needsStorage = segment.mode[0] === '1' || incident || segment.mode[2] === '1' &&
              (segment.mode !== '011' || (available.get(examId) ?? 0n) >= BigInt(segment.size));
            if (!needsStorage && wait) return;
            const orphanId = orphanIds.get(segment.id)!;
            const before = beforeUpload.get(orphanId);
            if (before && !before.completedAt) return;
            const prefix = `${examId}/${candidateId}`, filename = `${segment.id}.mp4`;
            let objectPath = `${prefix}/${filename}`;
            if (needsStorage) {
              if (segment.mode === '011' && !incident) available.set(examId, (available.get(examId) ?? 0n) - BigInt(segment.size));
              const stored = await storeFile({ filename: segment.filename, size: segment.size }, {
                prefix, filename, contentType: 'video/mp4', stableName: true, immutable: true,
              }, settings);
              objectPath = stored.objectPath;
            }
            return { examId, item: { segment, candidateId, objectPath, orphanId, stored: needsStorage, before } };
          }
          await removeSegment(segment.filename);
        }));
        for (const result of results) {
          if (result.status === 'rejected') {
            if ((result.reason as NodeJS.ErrnoException)?.code !== 'ENOENT') failedFiles++;
          } else if (result.value) {
            const { examId, item } = result.value;
            const group = staged.get(examId);
            if (group) group.push(item);
            else staged.set(examId, [item]);
          }
        }
      }
      for (const [examId, items] of staged) {
        try {
          const retry = await commitSegments(examId, items, settings, now);
          await Promise.all(items.filter(({ segment }) => !retry.has(segment.id)).map(({ segment }) => removeSegment(segment.filename)));
        } catch {
          failedBatches++;
        }
      }
    }
  }
  if (failedFiles || failedBatches) {
    console.error(`[live recording] will retry ${failedFiles} file operations and ${failedBatches} catalogue or cleanup batches`);
  }
}
