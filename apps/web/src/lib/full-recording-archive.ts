import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { MediaChannel, Prisma } from '@prisma/client';
import { prisma } from './db';
import { deletionStorage, fileDeletionId, queueFileDeletion } from './file-deletion';
import { renderFullRecording } from './full-recording-render';
import { nativeRecordingTimeMs, readNativeRecordingClock, type NativeRecordingClock } from './native-recording-clock';
import { getStorageSettings, type StorageSettings } from './settings';
import { isLiveRecordingObjectPath, LOCAL_RECORDING_STAGING, storedObjectExists } from './storage';
import { storeFullRecordingFile } from './full-recording-storage';
import { openS3ObjectStream } from './s3-object-stream';
import { incidentAlertsForSegments } from './recording-policy';
import { expireRecordingSegments, queueExpiredRecordingFiles } from './recording-expiry-storage';

const sessionFields = { id: true, memberStudentId: true, memberName: true, startedAt: true, endedAt: true } as const;
const candidateFields = { id: true, examNumber: true, name: true, teamName: true } as const;
const closedGrace = 120_000;
const currentSources = (now: Date): Prisma.MediaSegmentWhereInput => ({
  id: { startsWith: 'stream_' }, fullRecording: true, deletedAt: null, liveRecordingExpiresAt: { gt: now }, endedAt: { not: null },
});

type Member = { memberStudentId?: string | null; memberName?: string | null };
const digest = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function fullRecordingTrackId(examId: string, candidateId: string, channel: string, session: Member | null) {
  const student = session?.memberStudentId?.trim();
  const name = session?.memberName?.trim();
  return 'full_' + digest([examId, candidateId, channel, student ? ['student', student] : name ? ['name', name] : []]);
}

type Track = { id: string; examId: string; candidateId: string; memberName: string | null; channel: string;
  windowStart: Date; windowEnd: Date; expiresAt: Date; ready: boolean; byteSize: number; objectPath: string | null; examNumber: string; candidateName: string };

export async function fullRecordingTracks(examId: string, candidate: Prisma.CandidateWhereInput): Promise<Track[]> {
  const now = new Date();
  const [finished, pending] = await Promise.all([
    prisma.fullRecordingArchive.findMany({ where: { examId, candidate, expiresAt: { gt: now }, exam: { recordingsDeletedAt: null } },
      select: { id: true, examId: true, candidateId: true, memberName: true, channel: true, windowStart: true, windowEnd: true, expiresAt: true,
        byteSize: true, objectPath: true, candidate: { select: candidateFields } } }),
    prisma.mediaSegment.groupBy({ by: ['candidateId', 'sessionId', 'channel'], where: { ...currentSources(now), examId, candidate, exam: { recordingsDeletedAt: null } },
      _min: { startedAt: true }, _max: { endedAt: true, liveRecordingExpiresAt: true } }),
  ]);
  const tracks = new Map<string, Track>();
  for (const { candidate: owner, byteSize, ...row } of finished) {
    tracks.set(row.id, { ...row, ready: true, byteSize: Number(byteSize), examNumber: owner.examNumber, candidateName: owner.teamName || owner.name || owner.examNumber });
  }
  const [owners, sessions] = pending.length ? await Promise.all([
    prisma.candidate.findMany({ where: { AND: [candidate, { examId, id: { in: [...new Set(pending.flatMap(g => g.candidateId || []))] } }] }, select: candidateFields }),
    prisma.clientSession.findMany({ where: { examId, id: { in: [...new Set(pending.flatMap(g => g.sessionId || []))] } }, select: sessionFields }),
  ]) : [[], []];
  const people = new Map(owners.map(row => [row.id, row])), logins = new Map(sessions.map(row => [row.id, row]));
  for (const group of pending) {
    const owner = group.candidateId && people.get(group.candidateId);
    if (!owner || !group._min.startedAt || !group._max.endedAt || !group._max.liveRecordingExpiresAt) continue;
    const session = (group.sessionId && logins.get(group.sessionId)) || null;
    const id = fullRecordingTrackId(examId, owner.id, group.channel, session);
    const old = tracks.get(id);
    tracks.set(id, { id, examId, candidateId: owner.id, memberName: session?.memberName ?? old?.memberName ?? null, channel: group.channel,
      windowStart: new Date(Math.min(+(old?.windowStart ?? group._min.startedAt), +group._min.startedAt, +(session?.startedAt ?? group._min.startedAt))),
      windowEnd: new Date(Math.max(+(old?.windowEnd ?? group._max.endedAt), +group._max.endedAt, +(session?.endedAt ?? group._max.endedAt))),
      expiresAt: new Date(Math.max(+(old?.expiresAt ?? group._max.liveRecordingExpiresAt), +group._max.liveRecordingExpiresAt)),
      ready: false, byteSize: old?.byteSize ?? 0, objectPath: old?.objectPath ?? null, examNumber: owner.examNumber, candidateName: owner.teamName || owner.name || owner.examNumber });
  }
  return [...tracks.values()].sort((a, b) => a.examNumber.localeCompare(b.examNumber) || a.id.localeCompare(b.id));
}

type Span = { key: string; start: number; end: number; origin: number };
type Coverage = [number, number][];
function savedCoverage(raw: Prisma.JsonValue, start: number, end: number): Coverage {
  if (!Array.isArray(raw) || raw.length === 0) throw Error('Invalid archived recording timeline');
  let last = start;
  return raw.map(range => {
    if (!Array.isArray(range) || range.length !== 2) throw Error('Invalid archived recording interval');
    const [a,b] = range;
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < last || b <= a || b > end) throw Error('Invalid archived recording bounds');
    last = b;
    return [a,b];
  });
}

// Retain the original wall-clock intervals. A late segment may fill a black gap
// in a previous archive even after its original working files have been retired.
export function fullRecordingTimeline(spans: Span[], start: number, end: number) {
  const parts: { key: string | null; offsetSeconds: number; durationSeconds: number }[] = [];
  const coverage: Coverage = [];
  let cursor = start;
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const from = Math.max(cursor, span.start), to = Math.min(end, span.end);
    if (to <= from) continue;
    if (from > cursor) parts.push({ key: null, offsetSeconds: 0, durationSeconds: (from - cursor) / 1000 });
    parts.push({ key: span.key, offsetSeconds: (from - span.origin) / 1000, durationSeconds: (to - from) / 1000 });
    const last = coverage.at(-1);
    if (last && last[1] === from) last[1] = to;
    else coverage.push([from, to]);
    cursor = to;
  }
  if (cursor < end) parts.push({ key: null, offsetSeconds: 0, durationSeconds: (end - cursor) / 1000 });
  return { parts, coverage };
}

type SourceRow = { sessionId: string | null; objectPath: string; startedAt: Date; endedAt: Date | null };

// Older indexes used each filename's arrival time. A native publisher's decode
// clock remains continuous when RTMP drains buffered packets in a burst.
export async function storedRecordingSpans(rows: SourceRow[], files: Map<string, string>) {
  const bySession = new Map<string, Span[]>();
  const spans = rows.map(row => {
    if (!row.endedAt || row.endedAt <= row.startedAt) throw Error('Invalid recording interval');
    const span = { key: row.objectPath, start: +row.startedAt, end: +row.endedAt, origin: +row.startedAt };
    if (row.sessionId) {
      const list = bySession.get(row.sessionId);
      if (list) list.push(span);
      else bySession.set(row.sessionId, [span]);
    }
    return span;
  });
  for (const source of bySession.values()) {
    source.sort((a, b) => a.start - b.start);
    if (source.every((s, i) => i === 0 || Math.abs(s.start - source[i - 1].end) <= 2)) continue;
    const publishers = new Map<string, { span: Span; clock: NativeRecordingClock }[]>();
    for (const span of source) {
      const clock = await readNativeRecordingClock(files.get(span.key)!);
      if (!clock) continue;
      const list = publishers.get(clock.streamId);
      if (list) list.push({ span, clock });
      else publishers.set(clock.streamId, [{ span, clock }]);
    }
    let previousEnd = -Infinity;
    for (const samples of publishers.values()) {
      samples.sort((a, b) => a.clock.dtsNs < b.clock.dtsNs ? -1 : a.clock.dtsNs > b.clock.dtsNs ? 1 : 0);
      const first = samples[0];
      // Different publishers have independent clocks. If the new connection
      // starts before buffered footage ends, keep both recordings in sequence.
      const wall = Math.max(previousEnd, first.span.start);
      for (const { span, clock } of samples) {
        const duration = span.end - span.start;
        span.start = nativeRecordingTimeMs(wall, first.clock.dtsNs, clock.dtsNs);
        span.origin = span.start;
        span.end = span.start + duration;
        previousEnd = Math.max(previousEnd, span.end);
      }
    }
  }
  return spans;
}

async function renderInputs(settings: StorageSettings, sizes: Map<string, number>, directory: string) {
  const files = new Map<string, string>();
  const root = settings.provider === 'LOCAL' ? await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir)) : null;
  for (const [key, expected] of sizes) {
    let filename;
    if (root) {
      filename = await realpath(path.join(root, key));
      if (!filename.startsWith(root + path.sep)) throw Error('Invalid full recording path');
    } else {
      filename = path.join(directory, 'input-' + files.size + '.mp4');
      const signal = AbortSignal.timeout(2 * 3600_000);
      await pipeline(await openS3ObjectStream(settings, key, signal), createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal });
    }
    const info = await stat(/* turbopackIgnore: true */ filename);
    if (!info.isFile() || info.size !== expected || !expected) throw Error('Incomplete full recording input');
    files.set(key, filename);
  }
  return files;
}

type Seed = { examId: string; candidateId: string; channel: MediaChannel; session: Member | null };
async function workingDirectory(settings: StorageSettings) {
  if (settings.provider !== 'LOCAL') return os.tmpdir();
  // Keep the verified MP4 on the destination volume so storeFile can publish
  // it with one atomic hard link even when uploads is a separate Docker mount.
  const root = await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir));
  const staging = path.join(root, LOCAL_RECORDING_STAGING, 'full-videos');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  if (await realpath(staging) !== staging) throw Error('Invalid recording staging directory');
  return staging;
}

export async function archiveFullRecording(seed: Seed, now = new Date()) {
  const { examId, candidateId, channel } = seed;
  const id = fullRecordingTrackId(examId, candidateId, channel, seed.session);
  const cutoff = new Date(+now - closedGrace);
  const [exam, original, sessions] = await Promise.all([
    prisma.exam.findFirst({ where: { id: examId, recordingsDeletedAt: null, endAt: { lte: cutoff } }, select: { endAt: true } }),
    prisma.fullRecordingArchive.findUnique({ where: { id } }),
    prisma.clientSession.findMany({ where: { examId, candidateId }, select: sessionFields }),
  ]);
  if (!exam) return false;
  const logins = new Map(sessions.filter(s => fullRecordingTrackId(examId, candidateId, channel, s) === id).map(s => [s.id, s]));
  const scope: Prisma.MediaSegmentWhereInput = { examId, candidateId, channel, OR: [{ sessionId: { in: [...logins.keys()] } },
    ...(fullRecordingTrackId(examId, candidateId, channel, null) === id ? [{ sessionId: null }] : [])] };
  const rows = await prisma.mediaSegment.findMany({ where: { ...currentSources(now), ...scope },
    select: { id: true, objectPath: true, startedAt: true, endedAt: true, byteSize: true, liveRecordingExpiresAt: true,
      receivedAt: true, sessionId: true, channel: true }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] });
  if (!rows.length || rows.some(row => row.receivedAt > cutoff)) return false;

  let start = original ? +original.windowStart : Infinity, end = original ? +original.windowEnd : -Infinity;
  let expires = original ? +original.expiresAt : 0;
  const sizes = new Map<string, number>();
  const spans: Span[] = [];
  if (original) {
    if (!/^full_[a-f0-9]{64}\.mp4$/.test(path.basename(original.objectPath))
      || original.objectPath !== path.posix.join(examId, candidateId, path.basename(original.objectPath))) throw Error('Invalid archived recording key');
    for (const [a, b] of savedCoverage(original.coverage, start, end)) spans.push({ key: original.objectPath, start: a, end: b, origin: start });
    sizes.set(original.objectPath, Number(original.byteSize));
  }
  for (const row of rows) {
    if (!row.endedAt || row.endedAt <= row.startedAt || !row.liveRecordingExpiresAt || !isLiveRecordingObjectPath(row.objectPath)
      || !row.objectPath.startsWith(examId + '/' + candidateId + '/')) throw Error('Invalid full recording source');
    const session = row.sessionId ? logins.get(row.sessionId) : null;
    if (session?.startedAt) start = Math.min(start, +session.startedAt);
    end = Math.max(end, +(session?.endedAt ?? exam.endAt));
    expires = Math.max(expires, +row.liveRecordingExpiresAt);
    sizes.set(row.objectPath, row.byteSize);
  }
  const name = 'full_' + digest(randomUUID()) + '.mp4';
  const key = [examId, candidateId, name].join('/');
  const settings = await getStorageSettings();
  const directory = await mkdtemp(path.join(await workingDirectory(settings), 'proctor-full-recording-'));
  const heartbeat = setInterval(() => {
    const touched = new Date();
    void utimes(directory, touched, touched).catch(() => {});
  }, 60_000);
  heartbeat.unref();
  const storage = deletionStorage(settings);
  const cleanupId = fileDeletionId('MEDIA', key, storage);
  let cleanupPending = false;
  try {
    const files = await renderInputs(settings, sizes, directory);
    for (const calibrated of await storedRecordingSpans(rows, files)) {
      spans.push(calibrated);
      start = Math.min(start, calibrated.start);
      end = Math.max(end, calibrated.end);
    }
    const plan = fullRecordingTimeline(spans, start, end);
    const sourceVersion = digest([original?.sourceVersion ?? null, rows.map(row => row.id), start, end, plan.coverage]);
    const parts = plan.parts.map(part => ({ filename: part.key ? files.get(part.key)! : null, offsetSeconds: part.offsetSeconds, durationSeconds: part.durationSeconds }));
    const output = await renderFullRecording(parts, directory);
    // A process crash between the object write and database commit must leave a
    // durable cleanup job. The successful transaction cancels only this attempt.
    await queueFileDeletion(prisma, { kind: 'MEDIA', examId, objectPath: key, storage, requestedById: 'full-recording-archive',
      notBefore: new Date(Date.now() + 24 * 3600_000) });
    cleanupPending = true;
    await storeFullRecordingFile(output, key, settings);
    if (!await storedObjectExists(key, output.size, settings)) throw Error('Full recording write not verified');

    const published = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
      const [currentExam, current] = await Promise.all([
        tx.exam.findFirst({ where: { id: examId, recordingsDeletedAt: null, endAt: exam.endAt }, select: { id: true } }),
        tx.fullRecordingArchive.findUnique({ where: { id }, select: { sourceVersion: true } }),
      ]);
      if (!currentExam || current?.sourceVersion !== original?.sourceVersion || expires <= Date.now()) return false;
      // The exam lock is also held by ingest, recording deletion and retention.
      // Leave newly arrived rows marked as full sources for the following pass.
      for (let off = 0; off < rows.length; off += 200) {
        const ids = rows.slice(off, off + 200).map(row => row.id);
        const count = await tx.mediaSegment.count({ where: { ...scope, ...currentSources(new Date()), id: { in: ids } } });
        if (count !== ids.length) return false;
      }
      const data = { examId, candidateId, memberName: seed.session?.memberName || original?.memberName || null,
        channel, windowStart: new Date(start), windowEnd: new Date(end), expiresAt: new Date(expires), objectPath: key,
        byteSize: BigInt(output.size), coverage: plan.coverage, sourceVersion };
      await tx.fullRecordingArchive.upsert({ where: { id }, create: { id, ...data }, update: data });
      for (let off = 0; off < rows.length; off += 200) {
        const ids = rows.slice(off, off + 200).map(row => row.id);
        // Late incident reports can also use full-only footage. Keep a short
        // grace window for every mode before reclaiming unreferenced bytes.
        await tx.mediaSegment.updateMany({ where: { id: { in: ids } }, data: { fullRecording: false, fullArchivedAt: new Date() } });
      }
      if (original) await queueExpiredRecordingFiles(tx, examId, [original.objectPath], settings);
      await tx.fileDeletionJob.delete({ where: { id: cleanupId } });
      return true;
    }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 90_000 });
    cleanupPending = !published;
    return published;
  } finally {
    clearInterval(heartbeat);
    await rm(directory, { recursive: true, force: true });
    if (cleanupPending) await prisma.fileDeletionJob.updateMany({ where: { id: cleanupId, completedAt: null },
      data: { nextAttemptAt: new Date() } }).catch(() => {});
  }
}

// Shared evidence inputs remain available while delayed alerts or Reaction jobs
// can still claim them. After the grace period, keep only actual references.
export async function releaseArchivedWorkingFiles(now = new Date()) {
  const due = { fullArchivedAt: { lte: new Date(+now - 24 * 3600_000) }, fullRecording: false, deletedAt: null };
  const batch = await prisma.mediaSegment.findMany({ where: due, orderBy: [{ fullArchivedAt: 'asc' }, { id: 'asc' }], take: 200,
    select: { id: true, examId: true } });
  if (!batch.length) return 0;
  const settings = await getStorageSettings();
  for (const examId of new Set(batch.map(row => row.examId))) {
    const ids = batch.filter(row => row.examId === examId).map(row => row.id);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
      const rows = await tx.mediaSegment.findMany({ where: { ...due, id: { in: ids } },
        select: { id: true, sessionId: true, startedAt: true, endedAt: true, channel: true, objectPath: true,
          reactionSegments: { take: 1, select: { reactionId: true } } } });
      const incidents = await incidentAlertsForSegments(tx, rows, 'first');
      const explicit = await tx.alert.findMany({ where: { examId, evidenceDeletedAt: null, evidencePath: { in: rows.map(r => r.objectPath) } }, select: { evidencePath: true } });
      const used = new Set(explicit.map(a => a.evidencePath));
      const discard = rows.filter(r => !r.reactionSegments.length && !incidents.has(r.id) && !used.has(r.objectPath));
      await expireRecordingSegments(tx, examId, discard, now, settings);
      await tx.mediaSegment.updateMany({ where: { id: { in: ids } }, data: { fullArchivedAt: null } });
    }, { isolationLevel: 'ReadCommitted', timeout: 15_000 });
  }
  return batch.length;
}

const state = globalThis as typeof globalThis & { fullRecordingWorkerStarted?: boolean };
export function startFullRecordingWorker() {
  if (state.fullRecordingWorkerStarted) return;
  state.fullRecordingWorkerStarted = true;
  let cursor = '';
  const retry = new Map<string, number>();
  let lastTemporarySweep = 0;
  async function sweep() {
    let n = 0;
    try {
      if (Date.now() - lastTemporarySweep >= 6 * 3600_000) {
        lastTemporarySweep = Date.now();
        // A hard process/container stop bypasses the renderer's finally block.
        // Only reclaim private mkdtemp workspaces whose heartbeat has expired.
        const base = await workingDirectory(await getStorageSettings());
        for await (const entry of await opendir(base)) {
          if (!entry.isDirectory() || !/^proctor-full-recording-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
          const directory = path.join(base, entry.name);
          const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (info?.isDirectory() && (typeof process.getuid !== 'function' || info.uid === process.getuid())
            && info.mtimeMs < Date.now() - 48 * 3600_000) await rm(directory, { recursive: true, force: true });
        }
      }
      n = await releaseArchivedWorkingFiles();
    }
    catch { console.error('[full recording] working file cleanup deferred'); }
    setTimeout(sweep, n === 200 ? 1000 : 60_000).unref();
  }
  void sweep();
  async function tick() {
    let next = 10_000;
    try {
      const now = new Date();
      for (const [id, until] of retry) if (until <= +now) retry.delete(id);
      const seeds = await prisma.mediaSegment.findMany({ where: { ...currentSources(now), candidateId: { not: null },
        id: { startsWith: 'stream_', gt: cursor }, receivedAt: { lte: new Date(+now - closedGrace) },
        exam: { endAt: { lte: new Date(+now - closedGrace) }, recordingsDeletedAt: null } },
        orderBy: { id: 'asc' }, take: 100, select: { id: true, candidateId: true, examId: true, channel: true, session: { select: sessionFields } } });
      for (const row of seeds) {
        cursor = row.id;
        if (!row.candidateId) continue;
        const track = fullRecordingTrackId(row.examId, row.candidateId, row.channel, row.session);
        if (retry.has(track)) continue;
        retry.set(track, +now + 120_000);
        if (await archiveFullRecording({ ...row, candidateId: row.candidateId })) retry.delete(track);
        next = 100;
        break;
      }
      if (!seeds.length) cursor = '';
      else if (seeds.length === 100) next = 100;
    } catch { console.error('[full recording] archive deferred; working recordings retained'); }
    setTimeout(tick, next).unref();
  }
  void tick();
}
