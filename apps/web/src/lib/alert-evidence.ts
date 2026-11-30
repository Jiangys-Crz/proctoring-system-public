import { prisma } from './db';
import { publicObjectUrl } from './storage';
import { createEvidenceLookup, evidenceChannel, evidenceWindow, EVIDENCE_WINDOW_MS, LEGACY_SEGMENT_MS, type EvidenceAlert, type EvidenceSegment } from './evidence-window';

export async function evidenceForAlerts(alerts: (EvidenceAlert & { evidenceDeletedAt?: Date | null })[]) {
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

  // Repeated incidents in the same 60-second window used to generate nearly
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
      where: { deletedAt: null, AND: [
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
  const urls = new Map<string, Promise<string | null | undefined>>();
  const signed = (path: string) => {
    if (!urls.has(path)) urls.set(path, publicObjectUrl(path));
    return urls.get(path)!;
  };
  const findSegments = createEvidenceLookup([...records.values()]);
  return new Map(await Promise.all(alerts.map(async (alert) => {
    const evidence = evidenceWindow(alert, alert.evidenceDeletedAt ? [] : findSegments(alert), now);
    if (alert.evidenceDeletedAt) evidence.pending = false;
    return [alert.id, { ...evidence, segments: await Promise.all(evidence.segments.map(async (segment) => ({ ...segment, objectPath: await signed(segment.objectPath) || segment.objectPath }))) }] as const;
  })));
}
