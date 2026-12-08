import type { Prisma } from '@prisma/client';
import { AuthError } from './auth';
import { prisma } from './db';
import { resolveContestLiveRotation } from './contest-live-rotation-state';
import { contestLiveSessionStatuses } from './contest-live-media-sources';
import { deleteLiveWebRtcResource } from './live-webrtc';
import { canPublishChannel } from './media-publish-access';
import { publicContestLiveAccess } from './contest-live-access';
import { isContestLiveSupported } from './contest-live-contract';
import { readContestLiveRoster } from './contest-live-data';
import { compareLiveRosterMembers, liveTeamName } from './contest-live-scoring';
import { verifyContestLiveMediaToken } from './contest-live-media-token';
import { contestLiveTeamSlotCount, readContestLiveConfig, type ContestLiveSettings } from './contest-live-settings';

export function contestLiveActiveTeams(settings: ContestLiveSettings) {
  return new Set([
    ...settings.selectedTeamIds.slice(0, contestLiveTeamSlotCount[settings.teamMode]),
    ...(settings.spotlight.visible ? settings.spotlight.teamIds : []),
  ]);
}

export function contestLiveTeamChannelAllowed(settings: ContestLiveSettings, teamId: string, channel: string) {
  if (channel !== 'DESKTOP_SCREEN' && channel !== 'DESKTOP_CAMERA') return false;
  const media = channel === 'DESKTOP_SCREEN' ? 'screen' : 'camera';
  const legacy = settings.mediaMode === 'auto' || settings.mediaMode === 'both' || settings.mediaMode === media;
  if (settings.spotlight.visible && settings.spotlight.teamIds.includes(teamId) && legacy) return true;
  if (!settings.teamSlots) return legacy && contestLiveActiveTeams(settings).has(teamId);
  return settings.teamSlots.some(slot => slot?.teamId === teamId
    && (slot.primary === 'auto' || slot.primary === media || slot.secondary === media));
}

export function canUseContestLiveMedia({ settings, obsKeyHash }: ReturnType<typeof readContestLiveConfig>, access: string, teamId: string, channel: string) {
  const enabled = access === publicContestLiveAccess ? settings.publicEnabled && settings.publicMediaEnabled : obsKeyHash === access;
  return !!settings.freeze.at && enabled && contestLiveTeamChannelAllowed(settings, teamId, channel);
}

export function contestLiveTeamPhotoAllowed(settings: ContestLiveSettings, teamId: string) {
  if (!settings.teamRotation) return contestLiveActiveTeams(settings).has(teamId);
  return (settings.spotlight.visible && settings.spotlight.teamIds.includes(teamId)) ||
    !!settings.teamSlots?.some(slot => slot?.teamId === teamId && (slot.primary === 'photo' || slot.secondary === 'photo'));
}

const memberIdentity = { id: true, examNumber: true, memberOrder: true, teamName: true } as const;
export async function allowContestLiveMediaSession(examId: string, teamId: string, sessionId: string, channel: string,
  db: Pick<Prisma.TransactionClient, 'clientSession' | 'candidate' | 'examRoom'> = prisma) {
  const session = await db.clientSession.findFirst({
    where: { id: sessionId, examId, revokedAt: null, desktopDeviceId: { not: null }, status: { in: [...contestLiveSessionStatuses] } },
    select: {
      examId: true, candidateId: true, startedAt: true, status: true, revokedAt: true,
      exam: { select: { platform: true, contestType: true, contestRule: true } },
      candidate: { select: { ...memberIdentity, examId: true } },
    },
  });
  if (!session || session.candidate.examId !== examId || !isContestLiveSupported(session.exam.platform, session.exam.contestRule)) return false;
  const name = liveTeamName(session.exam, session.candidate);
  let leaderId = session.candidate.id;
  if (name) {
    // The indexed lookup returns only a matching group. Recheck the exact
    // spelling and use the same ordering as the scoreboard's JS grouping.
    const group = (await db.candidate.findMany({ where: { examId, teamName: name }, select: memberIdentity }))
      .filter(member => member.teamName === name);
    if (!group.some(member => member.id === session.candidateId)) return false;
    leaderId = group.reduce((first, member) => compareLiveRosterMembers(member, first) < 0 ? member : first).id;
  }
  return leaderId === teamId && await canPublishChannel(session, channel, db);
}

export async function allowContestLiveMediaGrant(examId: string, access: string, teamId: string, channel: string,
  db: Pick<Prisma.TransactionClient, 'contestLiveSettings'> = prisma, expectedRotation?: ContestLiveSettings['teamRotation']) {
  const settings = await db.contestLiveSettings.findUnique({ where: { examId },
    select: { settings: true, obsKeyHash: true, exam: { select: { platform: true, contestRule: true, startAt: true, endAt: true } } } });
  if (!settings || !isContestLiveSupported(settings.exam.platform, settings.exam.contestRule)) return false;
  const config = readContestLiveConfig(settings, settings.exam);
  // A connection registered under the exam lock must use the same rotation
  // whose deadline the WHEP handler will schedule after committing.
  if (expectedRotation !== undefined && JSON.stringify(expectedRotation) !== JSON.stringify(config.settings.teamRotation)) return false;
  const effective = await resolveContestLiveRotation(examId, config.settings);
  return canUseContestLiveMedia({ ...config, settings: effective }, access, teamId, channel);
}

export async function authorizeContestLiveMediaToken(token: string, sessionId: string, channel: string) {
  const claims = verifyContestLiveMediaToken(token, sessionId, channel);
  if (!claims) return false;
  const allowed = () => allowContestLiveMediaGrant(claims.examId, claims.access, claims.teamId, channel);
  return await allowed() && await allowContestLiveMediaSession(claims.examId, claims.teamId, sessionId, channel) && await allowed();
}

export async function pruneContestLiveRosterConnections(examId: string) {
  const connections = await prisma.contestLiveConnection.findMany({
    where: { examId }, select: { id: true, sessionId: true, teamId: true, channel: true },
  });
  if (!connections.length) return;
  const [source, sessions] = await Promise.all([
    readContestLiveRoster(examId),
    prisma.clientSession.findMany({
      where: { examId, id: { in: [...new Set(connections.map(connection => connection.sessionId))] },
        revokedAt: null, status: { in: [...contestLiveSessionStatuses] } },
      select: { id: true, candidateId: true },
    }),
  ]);
  const teamBySession = new Map(sessions.map(session => [session.id, source?.roster.byCandidate.get(session.candidateId)]));
  await removeContestLiveConnections(connections.filter(connection => teamBySession.get(connection.sessionId) !== connection.teamId),
    '考生名单已更新，部分直播观看连接暂未断开，请重试');
}

export async function removeContestLiveConnections(stale: { id: string; sessionId: string; channel: string }[],
  failureMessage = '设置已更新，部分观看连接暂未断开，请重试') {
  let failed = false;
  for (let offset = 0; offset < stale.length; offset += 8) {
    const results = await Promise.allSettled(stale.slice(offset, offset + 8).map(async connection => {
      await deleteLiveWebRtcResource(connection.id, connection.sessionId, connection.channel);
      return connection.id;
    }));
    const disconnected = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    failed ||= disconnected.length !== results.length;
    if (disconnected.length) {
      try { await prisma.contestLiveConnection.deleteMany({ where: { id: { in: disconnected } } }); }
      catch { failed = true; }
    }
  }
  if (failed) throw new AuthError(failureMessage, 502);
}
