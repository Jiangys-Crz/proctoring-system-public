import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ClientSession } from '@prisma/client';
import { requiredEnv, appBaseUrl } from './env';
import { liveRecordingMode } from './live-recording-mode';
import type { LiveRecordingMode } from './media-recording-control';
import { liveChannels, type LiveChannel } from './media-read-token';

type Policy = NonNullable<Parameters<typeof liveRecordingMode>[0]>;
type Session = Pick<ClientSession, 'id' | 'desktopTokenHash' | 'miniProgramTokenHash' | 'revokedAt'> & Partial<Policy>;
function sessionMode(session: Session, channel: LiveChannel) {
  if (session.saveFullRecording === undefined || session.saveIncidentRecording === undefined || session.reactionEnabled === undefined) return undefined;
  return liveRecordingMode({ saveFullRecording: session.saveFullRecording, saveIncidentRecording: session.saveIncidentRecording,
    reactionEnabled: session.reactionEnabled, recordingsDeletedAt: session.recordingsDeletedAt ?? null }, channel);
}
type Claims = { purpose: 'media-publish'; sessionId: string; channel: LiveChannel; binding: string; expiresAt: number; origin: string; recordingMode?: LiveRecordingMode };
const sign = (value: string) => createHmac('sha256', process.env.MEDIA_PUBLISH_SECRET || requiredEnv('SESSION_SECRET')).update(value).digest('base64url');
function binding(session: Session, channel: LiveChannel) {
  const hash = channel === 'MOBILE_CAMERA' ? session.miniProgramTokenHash : session.desktopTokenHash;
  return hash && !session.revokedAt ? sign(`media-session:${session.id}:${channel}:${hash}`) : null;
}
export function createMediaPublishToken(session: Session, channel: LiveChannel, now = Date.now()) {
  const current = binding(session, channel);
  if (!current) throw new Error('客户端会话已注销');
  const claims: Claims = { purpose: 'media-publish', sessionId: session.id, channel, binding: current, recordingMode: sessionMode(session, channel), expiresAt: now + 5 * 60_000, origin: new URL(appBaseUrl()).origin };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { token: `${payload}.${sign(`media-publish:${payload}`)}`, expiresAt: new Date(claims.expiresAt).toISOString() };
}
export function readMediaPublishClaims(value: string, sessionId: string, channel: string, now = Date.now()) {
  if (!value || value.length > 2048 || !liveChannels.includes(channel as LiveChannel)) return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const left = Buffer.from(signature), right = Buffer.from(sign(`media-publish:${payload}`));
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Claims;
    return claims.purpose === 'media-publish' && claims.sessionId === sessionId && claims.channel === channel &&
      claims.origin === new URL(appBaseUrl()).origin && Number.isSafeInteger(claims.expiresAt) && claims.expiresAt > now &&
      claims.expiresAt <= now + 5 * 60_000 && typeof claims.binding === 'string' ? claims : null;
  } catch { return null; }
}

export function matchMediaPublishSession(claims: Claims, session: Session, now = Date.now()) {
  const mode = sessionMode(session, claims.channel);
  // A settings edit after issuing a credential requires a new prepare call.
  // Legacy five-minute credentials remain compatible during a rolling update.
  return claims.sessionId === session.id && claims.expiresAt > now && claims.binding === binding(session, claims.channel)
    && (claims.recordingMode === undefined || mode === undefined || claims.recordingMode === mode);
}

export function verifyMediaPublishToken(value: string, session: Session, channel: string, now = Date.now()) {
  const claims = readMediaPublishClaims(value, session.id, channel, now);
  return claims !== null && matchMediaPublishSession(claims, session, now);
}
