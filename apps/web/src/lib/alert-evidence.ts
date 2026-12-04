import { prisma } from './db';
import { canonicalMediaObjectKey, mediaObjectAliases } from './media-object-references';
import { RECORDING_RETENTION_MS } from './recording-retention-policy';
import { getStorageSettings, type StorageSettings } from './settings';
import { isLiveRecordingObjectPath, isLocalRecordingStagingPath, publicObjectUrl } from './storage';
import { createEvidenceLookup, evidenceChannel, evidenceWindow, EVIDENCE_WINDOW_MS, LEGACY_SEGMENT_MS, type EvidenceAlert, type EvidenceSegment } from './evidence-window';

type Alert = EvidenceAlert & { evidenceDeletedAt?: Date | null; evidencePath?: string | null; examId?: string; candidateId?: string | null };

export function incidentSourceKey(value: string, owner: { examId?: string; candidateId?: string | null }, storage: StorageSettings) {
  const key = canonicalMediaObjectKey(value, storage);
  return owner.examId && owner.candidateId && key?.startsWith(owner.examId + '/' + owner.candidateId + '/') && !isLocalRecordingStagingPath(key) ? key : null;
}

export async function legacyIncidentKeys(alerts: Alert[], storage: StorageSettings) {
  const keys = new Map<string, string>();
  for (const alert of alerts) {
    const key = alert.evidencePath && incidentSourceKey(alert.evidencePath, alert, storage);
    if (key && !isLiveRecordingObjectPath(key) && /\.(mp4|m4v|webm|mov|mkv)$/i.test(key)) keys.set(alert.id, key);
  }
  // A pinned segment can outlive the index entry's eligibility. This fallback
  // is exclusively for legacy files that have no timed segment record.
  const indexed = new Set<string>();
  const unique = [...new Set(keys.values())];
  for (let start = 0; start < unique.length; start += 200) {
    const aliases = mediaObjectAliases(unique.slice(start, start + 200), storage);
    const rows = await prisma.mediaSegment.findMany({ where: { objectPath: { in: [...aliases.keys()] } }, select: { objectPath: true } });
    for (const row of rows) indexed.add(aliases.get(row.objectPath)!);
  }
  for (const [id, key] of keys) if (indexed.has(key)) keys.delete(id);
  return keys;
}

export async function storedAlertEvidence(alerts: Alert[], owner?: { candidateId: string; examId: string }) {
  const records = new Map<string, EvidenceSegment>();
  const streams = new Map<string, { sessionId: string; channel: ReturnType<typeof evidenceChannel>; times: number[] }>();
  for (const alert of alerts) {
    if (!alert.sessionId || alert.evidenceDeletedAt) continue;
    const channel = evidenceChannel(alert.type, alert);
    const key = `${alert.sessionId}\0${channel}`;
    let stream = streams.get(key);
    if (!stream) streams.set(key, stream = { sessionId: alert.sessionId, channel, times: [] });
    stream.times.push(alert.createdAt.getTime());
  }

  // Repeated incidents in the same incident window used to generate nearly
  // identical SQL OR clauses. Read their union, then match each alert below.
  const intervals: Array<{ sessionId: string; channel: ReturnType<typeof evidenceChannel>; start: number; end: number }> = [];
  for (const { sessionId, channel, times } of streams.values()) {
    let previous: typeof intervals[number] | undefined;
    for (const time of times.sort((a, b) => a - b)) {
      const start = time - EVIDENCE_WINDOW_MS, end = time + EVIDENCE_WINDOW_MS;
      if (previous && start <= previous.end) previous.end = end;
      else { previous = { sessionId, channel, start, end }; intervals.push(previous); }
    }
  }

  // Query each event's time range; a global "latest N" limit can silently omit
  // old incidents in busy exams and associate evidence from a different login.
  const now = new Date();
  for (let offset = 0; offset < intervals.length; offset += 100) {
    const segments = await prisma.mediaSegment.findMany({
      where: { ...owner, deletedAt: null, AND: [
        { OR: [{ liveRecordingExpiresAt: null }, { liveRecordingExpiresAt: { gt: now } }] },
        { OR: [{ NOT: { id: { startsWith: 'stream_' } } }, { reactionCache: false }, { incidentRecording: true }] },
      ],
        OR: intervals.slice(offset, offset + 100).map(({ sessionId, channel, start, end }) => ({
        sessionId, channel,
        startedAt: { lt: new Date(end) },
        OR: [
          { endedAt: { gt: new Date(start) } },
          { endedAt: null, startedAt: { gt: new Date(start - LEGACY_SEGMENT_MS) } }
        ]
      })) },
      select: { id: true, sessionId: true, channel: true, objectPath: true, startedAt: true, endedAt: true }
    });
    for (const segment of segments) records.set(segment.id, segment);
  }
  const findSegments = createEvidenceLookup([...records.values()]);
  return new Map(alerts.map(alert => [alert.id, evidenceWindow(alert, alert.evidenceDeletedAt ? [] : findSegments(alert), now)]));
}

export async function evidenceForAlerts(alerts: Alert[], view: 'segments' | 'playback' = 'segments') {
  const windows = await storedAlertEvidence(alerts);
  const urls = new Map<string, Promise<string | null | undefined>>();
  const signed = (path: string) => {
    if (!urls.has(path)) urls.set(path, publicObjectUrl(path));
    return urls.get(path)!;
  };
  const now = Date.now();
  const pinned = alerts.filter(alert => alert.evidencePath && !alert.evidenceDeletedAt && +alert.createdAt + RECORDING_RETENTION_MS > now
    && !windows.get(alert.id)!.segments.length);
  const legacy = pinned.length ? await legacyIncidentKeys(pinned, await getStorageSettings()) : new Map<string, string>();
  return new Map(await Promise.all(alerts.map(async alert => {
    const evidence = windows.get(alert.id)!;
    const expired = !!alert.evidenceDeletedAt || +alert.createdAt + RECORDING_RETENTION_MS <= now;
    if (expired) evidence.pending = false;
    const legacyFile = legacy.has(alert.id);
    const videoUrl = !expired && !evidence.pending && (evidence.segments.length || legacyFile)
      ? '/api/recordings/incidents/' + encodeURIComponent(alert.id) + '/video' : null;
    return [alert.id, { ...evidence, videoUrl, legacyFile,
      segments: view === 'playback' ? [] : await Promise.all(evidence.segments.map(async segment => ({ ...segment, objectPath: await signed(segment.objectPath) || segment.objectPath })))
    }] as const;
  })));
}
