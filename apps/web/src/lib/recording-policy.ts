import type { Prisma } from '@prisma/client';
import { createEvidenceLookup, EVIDENCE_WINDOW_MS, type EvidenceInterval } from './evidence-window';
import { isLiveRecordingObjectPath } from './storage';
import type { LiveChannel } from './media-read-token';

/** Scope reads to the union of the requested windows in each login session.
 * Adjacent segments share a query, then use the evidence index to assign each
 * alert to its exact recording channel and open time interval. */
export async function incidentAlertsForSegments(db: Pick<Prisma.TransactionClient, 'alert'>, segments: EvidenceInterval[], collect: 'first' | 'all') {
  const complete = segments.filter((s): s is EvidenceInterval & { sessionId: string; endedAt: Date } => Boolean(s.sessionId && s.endedAt));
  const findSegments = createEvidenceLookup(complete);
  const windows: { sessionId: string; start: number; end: number }[] = [];
  complete.sort((a, b) => {
    if (a.sessionId === b.sessionId) return +a.startedAt - +b.startedAt;
    return a.sessionId < b.sessionId ? -1 : 1;
  });
  for (const segment of complete) {
    const start = +segment.startedAt - EVIDENCE_WINDOW_MS;
    const end = +segment.endedAt + EVIDENCE_WINDOW_MS;
    const previous = windows.at(-1);
    if (previous && previous.sessionId === segment.sessionId && start < previous.end) previous.end = Math.max(previous.end, end);
    else windows.push({ sessionId: segment.sessionId, start, end });
  }

  const matches = new Map<string, string[]>();
  for (let offset = 0; offset < windows.length; offset += 100) {
    const alerts = await db.alert.findMany({
      where: { evidenceDeletedAt: null, OR: windows.slice(offset, offset + 100).map(({ sessionId, start, end }) => ({
        sessionId, createdAt: { gt: new Date(start), lt: new Date(end) },
      })) },
      select: { id: true, type: true, message: true, sessionId: true, createdAt: true },
    });
    for (const alert of alerts) {
      for (const segment of findSegments(alert)) {
        const ids = matches.get(segment.id);
        if (!ids) matches.set(segment.id, [alert.id]);
        else if (collect === 'all') ids.push(alert.id);
      }
    }
  }
  return matches;
}

/** New alerts may only attach a current server recording from their own
 * channel. Older alert records can still be played through the catalogue. */
export async function liveAlertEvidencePath(db: Pick<Prisma.TransactionClient, 'mediaSegment'>, options: {
  sessionId: string; channel: LiveChannel; occurredAt: Date; now: Date; objectPath?: string;
}) {
  const { sessionId, channel, occurredAt, now, objectPath } = options;
  if (objectPath && !isLiveRecordingObjectPath(objectPath)) return undefined;
  const match = await db.mediaSegment.findFirst({
    where: { sessionId, deletedAt: null, channel, id: { startsWith: 'stream_' }, liveRecordingExpiresAt: { gt: now },
      OR: [{ fullRecording: true }, { incidentRecording: true }],
      startedAt: { gte: new Date(+occurredAt - EVIDENCE_WINDOW_MS), lte: occurredAt },
      ...(objectPath ? { objectPath } : {}) },
    orderBy: { startedAt: 'desc' }, select: { objectPath: true },
  });
  return match && isLiveRecordingObjectPath(match.objectPath) ? match.objectPath : undefined;
}
