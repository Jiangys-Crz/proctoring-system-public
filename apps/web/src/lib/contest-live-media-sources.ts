import { prisma } from './db';
import { monitorLiveStatus } from './monitor-live-status';
import { digestContestLiveValue, normalizeContestLiveAccount } from './contest-live-access';
import type { ContestLiveTeam } from './contest-live-contract';
import type { ContestLiveChannel } from './contest-live-media-token';

export const contestLiveSessionStatuses = ['APPROVED', 'IN_EXAM', 'LOCKED', 'OFFLINE'] as const;

export function contestLivePhotoAccountHash(account: string) {
  return digestContestLiveValue(normalizeContestLiveAccount(account));
}

export async function readReadyContestLiveStreams(examId: string, teams: readonly ContestLiveTeam[]) {
  const candidateIds = [...new Set(teams.flatMap(team => team.candidateIds))];
  const sessions = candidateIds.length ? await prisma.clientSession.findMany({
      where: {
        examId, candidateId: { in: candidateIds }, revokedAt: null, desktopDeviceId: { not: null },
        status: { in: [...contestLiveSessionStatuses] }, exam: { endAt: { gt: new Date() } },
      },
      orderBy: [{ lastDesktopSeenAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true, candidateId: true, status: true },
    }) : [];
  const { bySession } = await monitorLiveStatus.readyChannels(sessions);
  type Session = typeof sessions[number];
  const byCandidate = new Map<string, Session[]>();
  for (const session of sessions) {
    if (!bySession.has(session.id)) continue;
    const list = byCandidate.get(session.candidateId) || [];
    list.push(session);
    byCandidate.set(session.candidateId, list);
  }
  return (team: ContestLiveTeam, channel: ContestLiveChannel, preferredChannel?: ContestLiveChannel) => {
    const sessions = team.candidateIds.flatMap(id => byCandidate.get(id) || []);
    const firstReady = (requested: ContestLiveChannel) => sessions.find(session => bySession.get(session.id)?.includes(requested));
    const preferred = preferredChannel && firstReady(preferredChannel);
    return preferred && bySession.get(preferred.id)?.includes(channel) ? preferred : firstReady(channel);
  };
}

export async function readContestLivePhotos(examId: string, teams: readonly ContestLiveTeam[]) {
  const photoHashes = [...new Set(teams.flatMap(team => [team.account, ...team.accounts]).filter(Boolean).map(contestLivePhotoAccountHash))];
  const photos = photoHashes.length ? await prisma.contestLivePhoto.findMany({
      where: { examId, accountHash: { in: photoHashes } },
      select: { id: true, accountHash: true, updatedAt: true },
    }) : [];
  const byAccount = new Map(photos.map(photo => [photo.accountHash, photo]));
  return (team: ContestLiveTeam) => [team.account, ...team.accounts].map(account => byAccount.get(contestLivePhotoAccountHash(account))).find(Boolean);
}
