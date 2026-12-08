import type { ContestLiveData } from './contest-live-contract';
import type { contestLiveViewer } from './contest-live-access';
import { broadcastRosterTeam, contestLiveOrganizationLogos, rosterOrganizationKey } from './contest-live-branding';
import { readReadyContestLiveStreams, readContestLivePhotos } from './contest-live-media-sources';
import { contestLiveActiveTeams, contestLiveTeamPhotoAllowed, contestLiveTeamChannelAllowed } from './contest-live-media';
import { signContestLivePhotoTarget, signContestLiveTarget, type ContestLiveChannel } from './contest-live-media-token';
import { applyContestLiveMedals } from './contest-live-medals';
import type { ContestLiveResponse } from './contest-live-settings';
import { normalizeReactionOrganizationName } from './reaction-branding-contract';

export { contestLivePhotoAccountHash } from './contest-live-media-sources';

export function contestLiveApiPath(examId: string) {
  return `/api/exams/${encodeURIComponent(examId)}/contest-live`;
}

export async function contestLiveBroadcast(data: ContestLiveData, viewer: Awaited<ReturnType<typeof contestLiveViewer>>): Promise<ContestLiveResponse> {
  const { settings, manage, mediaAllowed, key, access, obsKeyActive } = viewer;
  const examId = data.exam.id;
  const base = contestLiveApiPath(examId);
  const active = contestLiveActiveTeams(settings);
  const visible = mediaAllowed ? data.teams.filter(team => manage || active.has(team.id)) : [];
  const [readySession, teamPhoto, logos] = await Promise.all([
    readReadyContestLiveStreams(examId, visible.filter(team => manage ||
      contestLiveTeamChannelAllowed(settings, team.id, 'DESKTOP_SCREEN') || contestLiveTeamChannelAllowed(settings, team.id, 'DESKTOP_CAMERA'))),
    readContestLivePhotos(examId, visible.filter(team => manage || contestLiveTeamPhotoAllowed(settings, team.id))),
    contestLiveOrganizationLogos(data.teams),
  ]);
  return {
    settings: { ...settings, obsKeyActive },
    contest: {
      ...data,
      standings: applyContestLiveMedals(data.standings, data.exam.scoring, settings.medals, data.exam.beforeStart),
      sourceError: manage ? data.sourceError : null,
      teams: data.teams.map(team => {
        const preferred = settings.teamSlots ? undefined : settings.mediaMode === 'camera' ? 'DESKTOP_CAMERA' : 'DESKTOP_SCREEN';
        const stream = (channel: ContestLiveChannel) => {
          const ready = readySession(team, channel, preferred);
          if (!ready) return null;
          const params = new URLSearchParams({ sessionId: ready.id, channel });
          if (manage) return `/api/media/whep?${params}`;
          if (!access || !contestLiveTeamChannelAllowed(settings, team.id, channel)) return null;
          params.set('teamId', team.id);
          params.set('target', signContestLiveTarget(examId, team.id, ready.id, channel, access));
          if (key) params.set('key', key);
          return `${base}/whep?${params}`;
        };
        const photo = mediaAllowed && (manage || contestLiveTeamPhotoAllowed(settings, team.id)) ? teamPhoto(team) : undefined;
        const photoQuery = new URLSearchParams(photo ? { v: photo.updatedAt.getTime().toString() } : {});
        if (key) photoQuery.set('key', key);
        if (photo && access) {
          photoQuery.set('teamId', team.id);
          photoQuery.set('target', signContestLivePhotoTarget(examId, team.id, photo.id, access));
        }
        const school = normalizeReactionOrganizationName(team.organization);
        const logo = logos.get(rosterOrganizationKey(team));
        const logoQuery = new URLSearchParams({ school });
        if (key) logoQuery.set('key', key);
        return {
          ...broadcastRosterTeam(team),
          ...(manage ? {} : { account: '', accounts: [], candidateIds: [] }),
          photoUrl: photo ? `${base}/photos/${encodeURIComponent(photo.id)}?${photoQuery}` : null,
          organizationLogoUrl: logo ? `${base}/logos/${encodeURIComponent(logo.id)}?${logoQuery}` : null,
          media: { screenUrl: stream('DESKTOP_SCREEN'), cameraUrl: stream('DESKTOP_CAMERA') },
        };
      }),
    },
  };
}
