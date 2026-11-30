import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from './db';
import { publicTestExamId } from './public-test';
import { deletionStorage, queueFileDeletion } from './file-deletion';
import { getStorageSettings, type StorageSettings } from './settings';
import { storeFile } from './storage';
import { EVIDENCE_WINDOW_MS, evidenceChannel } from './evidence-window';
import { activeReactionStates } from './reaction-domain';
import { reactionStoredBytes } from './reaction-storage-budget';
import { withMediaSegmentWrite } from './media-segment-write';
import { RECORDING_RETENTION_MS } from './recording-retention-policy';
import type { LiveChannel } from './media-read-token';
import type { LiveRecordingMode } from './media-recording-control';

export const LIVE_RECORDING_RETENTION_MS = RECORDING_RETENTION_MS;
const INCIDENT_PROCESSING_GRACE_MS = 30_000;
const UNCLOSED_FILE_RETENTION_MS = 24 * 60 * 60_000;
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
type Incident = { id: string; createdAt: Date };

export function liveSegmentTime(filename: string, durationText: string) {
  const match = mediaFilename.exec(filename);
  if (!match || !/^\d+(?:\.\d+)?\s*$/.test(durationText)) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5].slice(0, 3)}Z`;
  const startedAt = new Date(iso);
  const duration = Number(durationText);
  if (!Number.isFinite(+startedAt) || startedAt.toISOString() !== iso || !(duration > 0 && duration <= 600)) return null;
  return { startedAt, endedAt: new Date(+startedAt + Math.max(1, Math.round(duration * 1000))), duration };
}

export function incidentOverlaps(time: Date, startedAt: Date, endedAt: Date) {
  return +time - EVIDENCE_WINDOW_MS < +endedAt && +time + EVIDENCE_WINDOW_MS > +startedAt;
}

function missingFile(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

async function removeSegment(filename: string) {
  await unlink(filename).catch(missingFile);
  await unlink(`${filename}.complete`).catch(missingFile);
}

async function scanSpool(root: string, now: Date) {
  const spool = path.join(root, 'live');
  const sources = await readdir(spool, { withFileTypes: true }).catch(error => { missingFile(error); return []; });
  const segments: Segment[] = [];
  for (const source of sources) {
    const match = source.isDirectory() && mediaDirectory.exec(source.name);
    if (!match) continue;
    const [, sessionId, channel] = match;
    const directory = path.join(spool, source.name);
    const modes = await readdir(directory, { withFileTypes: true }).catch(error => { missingFile(error); return []; });
    for (const entry of modes) {
      if (!entry.isDirectory() || !modeDirectory.test(entry.name) || entry.name === '000') continue;
      const mode = entry.name as LiveRecordingMode;
      const subdirectory = path.join(directory, mode);
      const files = await readdir(subdirectory, { withFileTypes: true }).catch(error => { missingFile(error); return []; });
      const names = new Set(files.filter(file => file.isFile()).map(file => file.name));
      for (const name of names) {
        if (name.endsWith('.complete')) {
          if (!names.has(name.slice(0, -9))) await unlink(path.join(subdirectory, name)).catch(missingFile);
          continue;
        }
        const finalName = mediaFilename.test(name);
        if (!finalName && !/\.mp4\.complete\.\d+$/.test(name)) continue;
        const filename = path.join(subdirectory, name);
        const complete = names.has(`${name}.complete`);
        const info = await lstat(filename).catch(missingFile);
        if (!info?.isFile()) continue;
        if (!finalName || !complete) {
          // A media process crash can leave an unfinalized last segment. Do
          // not promote a file with no native completion marker.
          if (info.mtimeMs < +now - UNCLOSED_FILE_RETENTION_MS) await unlink(filename).catch(missingFile);
          continue;
        }
        const marker = await readFile(`${filename}.complete`, 'utf8').catch(missingFile);
        if (marker === undefined) continue;
        const timing = liveSegmentTime(name, marker);
        if (!timing || !info.size || info.size > 2_147_483_647 || +timing.endedAt <= +now - LIVE_RECORDING_RETENTION_MS) {
          await removeSegment(filename);
          continue;
        }
        segments.push({
          id: `stream_${createHash('sha256').update(`${source.name}/${mode}/${name}`).digest('hex')}`,
          sessionId, channel: channel as LiveChannel, mode, filename, size: info.size, ...timing,
        });
      }
    }
  }
  return segments.sort((a, b) => +a.endedAt - +b.endedAt);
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
    const [owners, existing, alerts] = await Promise.all([
      prisma.clientSession.findMany({
        where: { id: { in: [...new Set(batch.map(segment => segment.sessionId))] } },
        select: { id: true, examId: true, candidateId: true, exam: { select: { recordingsDeletedAt: true } } },
      }),
      prisma.mediaSegment.findMany({ where: { id: { in: batch.map(segment => segment.id) } }, select: { id: true } }),
      incidentInputs.length ? prisma.alert.findMany({
        where: { sessionId: { in: [...new Set(incidentInputs.map(segment => segment.sessionId))] }, evidenceDeletedAt: null,
          createdAt: { gt: new Date(Math.min(...incidentInputs.map(segment => +segment.startedAt)) - EVIDENCE_WINDOW_MS),
            lt: new Date(Math.max(...incidentInputs.map(segment => +segment.endedAt)) + EVIDENCE_WINDOW_MS) } },
        select: { id: true, sessionId: true, type: true, message: true, createdAt: true },
      }) : [],
    ]);
    const bySession = new Map(owners.map(owner => [owner.id, owner]));
    const committed = new Set(existing.map(row => row.id));
    const incidents = new Map<string, Incident[]>();
    for (const alert of alerts) {
      const key = `${alert.sessionId}/${evidenceChannel(alert.type, alert)}`;
      const times = incidents.get(key);
      if (times) times.push(alert);
      else incidents.set(key, [alert]);
    }
    for (let start = 0; start < batch.length; start += 6) {
      const results = await Promise.allSettled(batch.slice(start, start + 6).map(async segment => {
        const owner = bySession.get(segment.sessionId);
        if (owner && owner.examId !== testExamId && !owner.exam.recordingsDeletedAt && !committed.has(segment.id)) {
          const matching = segment.mode[1] === '1' && segment.mode[0] === '0'
            ? (incidents.get(`${segment.sessionId}/${segment.channel}`) ?? [])
              .filter(alert => incidentOverlaps(alert.createdAt, segment.startedAt, segment.endedAt)).map(alert => alert.id) : [];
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
