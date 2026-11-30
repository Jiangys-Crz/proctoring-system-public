import { prisma } from './db';
import type { Prisma } from '@prisma/client';
import { evidenceChannel, EVIDENCE_WINDOW_MS } from './evidence-window';
import { isLiveRecordingObjectPath } from './storage';
import type { LiveChannel } from './media-read-token';

export async function isIncidentRecording(sessionId: string, channel: string, startedAt: Date, endedAt: Date, db: Pick<Prisma.TransactionClient, 'alert'> = prisma) {
  const events = await db.alert.findMany({ where: { sessionId, evidenceDeletedAt: null,
    createdAt: { gt: new Date(startedAt.getTime() - EVIDENCE_WINDOW_MS), lt: new Date(endedAt.getTime() + EVIDENCE_WINDOW_MS) }
  }, select: { id: true, type: true, message: true } });
  return events.some(event => evidenceChannel(event.type, event) === channel);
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
