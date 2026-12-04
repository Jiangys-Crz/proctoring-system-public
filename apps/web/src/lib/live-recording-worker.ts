import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { getStorageSettings } from './settings';
import { publicTestExamId } from './public-test';
import { ingestLiveRecordings, liveRecordingDirectory, liveRecordingMode, recoverLiveRecordingMarkers } from './live-recordings';
import { listLiveRecordingPaths, removeLiveRecordingPath, setLiveRecording } from './media-recording-control';
import { withMediaSegmentWrite } from './media-segment-write';
import { incidentAlertsForSegments } from './recording-policy';
import { sweepIncidentFiles } from './incident-video-cache';
import { expireFullRecordingArchives, expireRecordingSegments } from './recording-expiry-storage';
import { expireReactionRecordings } from './reaction-retention';
import type { LiveChannel } from './media-read-token';

export const liveRecordingPolicySelect = {
  saveFullRecording: true, saveIncidentRecording: true, reactionEnabled: true, recordingsDeletedAt: true,
} as const;

export async function prepareLiveRecording(sessionId: string, examId: string, channel: LiveChannel,
  exam: Parameters<typeof liveRecordingMode>[0]) {
  if (!liveRecordingDirectory()) return;
  const mode = liveRecordingMode(exam, channel);
  if (mode === '000' || examId === await publicTestExamId()) return;
  try {
    await setLiveRecording(sessionId, channel, mode);
  } catch {
    // A control API outage should leave monitoring available. The reconciler
    // sets the policy on the established source as soon as the API recovers.
    console.error('[live recording] could not prepare publisher recording');
  }
}

async function reconcileLiveRecordingPaths() {
  const paths = await listLiveRecordingPaths();
  if (!paths.length) return;
  const testExamId = await publicTestExamId();
  for (let offset = 0; offset < paths.length; offset += 150) {
    const batch = paths.slice(offset, offset + 150);
    const sessions = await prisma.clientSession.findMany({
      where: { id: { in: [...new Set(batch.map(item => item.sessionId))] } },
      select: {
        id: true, examId: true, revokedAt: true, status: true,
        exam: { select: { ...liveRecordingPolicySelect, endAt: true } },
      },
    });
    const byId = new Map(sessions.map(session => [session.id, session]));
    const now = Date.now();
    for (let i = 0; i < batch.length; i += 8) await Promise.all(batch.slice(i, i + 8).map(async item => {
      const session = byId.get(item.sessionId);
      const active = session && session.examId !== testExamId && !session.revokedAt && session.status !== 'FINISHED' && +session.exam.endAt > now;
      // Live session shutdown closes the publisher separately. Reconcile
      // recording options in place so a setting edit also affects open streams.
      const mode = liveRecordingMode(active ? session.exam : null, item.channel);
      if (mode === '000' && item.configured && item.mode && item.mode !== '000') await removeLiveRecordingPath(item.sessionId, item.channel);
      else if (mode !== '000' && item.ready && mode !== item.mode) await setLiveRecording(item.sessionId, item.channel, mode);
    }));
  }
}

export async function expireLiveRecordings(now = new Date(), examId?: string) {
  const due: Prisma.MediaSegmentWhereInput = {
    ...(examId ? { examId } : {}),
    liveRecordingExpiresAt: { lte: now }, deletedAt: null,
    channel: { notIn: ['IDENTITY_PHOTO', 'ROOM_VIDEO'] },
  };
  const candidates = await prisma.mediaSegment.findMany({
    where: due, orderBy: { liveRecordingExpiresAt: 'asc' }, take: 500, select: { id: true, examId: true },
  });
  return cleanRecordingBatch(candidates, now, async (tx, _examId, ids) => {
    const segments = await tx.mediaSegment.findMany({ where: { ...due, id: { in: ids } }, select: { id: true, objectPath: true } });
    // Saved Reaction outputs have their own lifetime. Expired raw sources
    // must still be removed even while the event worker is offline.
    await tx.reactionSegment.deleteMany({ where: { segmentId: { in: segments.map(segment => segment.id) } } });
    return segments;
  });
}

export async function expireLiveReactionCache(now = new Date(), examId?: string) {
  const receivedBefore = new Date(+now - 60_000);
  const candidates = await prisma.$queryRaw<{id: string; examId: string}[]>`
    SELECT m.id, m.examId FROM MediaSegment m JOIN ReactionConfig c ON c.examId = m.examId
    WHERE m.reactionCache = TRUE AND m.deletedAt IS NULL AND LEFT(m.id, 7) = 'stream_'
      AND m.receivedAt < ${receivedBefore} AND m.endedAt < TIMESTAMPADD(SECOND, -c.bufferSeconds, ${now})
      ${examId ? Prisma.sql`AND m.examId = ${examId}` : Prisma.empty}
      AND NOT EXISTS (SELECT 1 FROM ReactionSegment r WHERE r.segmentId = m.id)
    ORDER BY m.endedAt LIMIT 500`;
  return cleanRecordingBatch(candidates, now, async (tx, examId, ids) => {
    const config = await tx.reactionConfig.findUnique({ where: { examId }, select: { bufferSeconds: true } });
    if (!config) return [];
    const stale = await tx.mediaSegment.findMany({ where: {
      id: { in: ids }, deletedAt: null, reactionCache: true,
      endedAt: { lt: new Date(+now - config.bufferSeconds * 1000) }, reactionSegments: { none: {} },
    }, select: { id: true, sessionId: true, channel: true, objectPath: true, incidentRecording: true, startedAt: true, endedAt: true } });
    const incidents = await incidentAlertsForSegments(tx, stale.filter(segment => segment.incidentRecording), 'first');
    const kept = [...incidents.keys()];
    const expired = stale.filter(segment => !incidents.has(segment.id));
    if (kept.length) await tx.mediaSegment.updateMany({ where: { id: { in: kept } }, data: { reactionCache: false } });
    return expired;
  });
}

async function cleanRecordingBatch(candidates: { id: string; examId: string }[], now: Date,
  eligible: (tx: Prisma.TransactionClient, examId: string, ids: string[]) => Promise<{ id: string; objectPath: string }[]>) {
  if (candidates.length === 0) return 0;
  const settings = await getStorageSettings();
  const groups = new Map<string, string[]>();
  for (const candidate of candidates) {
    const ids = groups.get(candidate.examId);
    if (ids) ids.push(candidate.id);
    else groups.set(candidate.examId, [candidate.id]);
  }
  let expired = 0;
  for (const [examId, ids] of groups) {
    expired += await withMediaSegmentWrite(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
      const segments = await eligible(tx, examId, ids);
      return expireRecordingSegments(tx, examId, segments, now, settings);
    });
  }
  return expired;
}

const state = globalThis as typeof globalThis & {
  liveRecordingWorker?: boolean;
};

export function startLiveRecordingWorker() {
  const directory = liveRecordingDirectory();
  if (state.liveRecordingWorker) return;
  state.liveRecordingWorker = true;

  function run(job: () => Promise<unknown>, interval: number, description: string) {
    const tick = async () => {
      try { await job(); }
      catch { console.error(`[live recording] ${description} failed; will retry`); }
      setTimeout(tick, interval).unref();
    };
    void tick();
  }

  if (directory) {
    let recoveryCursor = '';
    run(async () => { recoveryCursor = await recoverLiveRecordingMarkers(directory, new Date(), recoveryCursor); }, 60_000, 'unfinished segment recovery');
    run(() => ingestLiveRecordings(directory), 2_000, 'segment import');
    run(reconcileLiveRecordingPaths, 4_000, 'media policy reconciliation');
  }
  run(async () => {
    const deadline = Date.now() + 5_000;
    while (await expireLiveReactionCache() === 500 && Date.now() < deadline) { /* drain full batches */ }
  }, 10_000, 'rolling cache cleanup');
  run(async () => {
    const deadline = Date.now() + 12_000;
    while (await expireLiveRecordings() === 500 && Date.now() < deadline) { /* drain full batches */ }
  }, 30_000, 'recording retention cleanup');
  run(() => sweepIncidentFiles(), 15 * 60_000, 'incident video retention');
  run(async () => {
    const deadline = Date.now() + 5_000;
    while (await expireFullRecordingArchives() === 100 && Date.now() < deadline) { /* continue while the expiry batch is full */ }
  }, 30_000, 'full recording archive retention');
  run(() => expireReactionRecordings(), 30_000, 'Reaction retention cleanup');
}
