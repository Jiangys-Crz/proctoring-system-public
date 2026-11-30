import { AuthError } from '@/lib/auth';
import { authorizeContestDisplay, getContestDisplayViewer } from '@/lib/contest-display-config';
import { sharedContestDisplayConfig } from '@/lib/contest-display-events';
import { availableContestDisplayHistory } from '@/lib/contest-display-history';
import { readContestLogoBytes, readContestPhotoBytes, readContestPhotoMetadata } from '@/lib/contest-image-data';
import { contestLiveHeaders } from '@/lib/contest-live-access';
import { contestLiveOrganizationLogos } from '@/lib/contest-live-branding';
import { contestLivePhotoAccountHash } from '@/lib/contest-live-broadcast';
import { readSharedContestLiveRoster } from '@/lib/contest-live-data';
import { matchesContestDisplayHistoryLogo } from '@/lib/contest-live-media-token';
import { fail } from '@/lib/http';
import { normalizeReactionOrganizationName } from '@/lib/reaction-branding-contract';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: { params: Promise<{ id: string; kind: string; assetId: string }> }) {
  try {
    const { id, kind, assetId } = await params;
    if (kind !== 'logo' && kind !== 'history-logo' && kind !== 'photo') return fail('XCPC 大屏素材不存在', 404);
    const [config, viewer] = await Promise.all([sharedContestDisplayConfig(id), getContestDisplayViewer(request, id)]);
    authorizeContestDisplay(config, viewer);
    const query = new URL(request.url).searchParams;
    if (kind === 'logo' || kind === 'history-logo') {
      const school = normalizeReactionOrganizationName(query.get('school') || '');
      if (!school || school.length > 200) return fail('校徽不存在', 404);
      if (kind === 'history-logo') {
        const archived = query.get('archive') || '';
        if (!config.settings.historyExamIds?.includes(archived) ||
          !matchesContestDisplayHistoryLogo(query.get('grant') || '', id, archived, config.revision, school, assetId) ||
          !(await availableContestDisplayHistory(id, [archived])).length) return fail('校徽不存在', 404);
      } else {
        const source = await readSharedContestLiveRoster(id);
        if (!source?.roster.teams.some(team => normalizeReactionOrganizationName(team.organization) === school)) return fail('校徽不存在', 404);
      }
      const logo = (await contestLiveOrganizationLogos([school])).get(school);
      if (!logo || logo.id !== assetId) return fail('校徽不存在', 404);
      const bytes = await readContestLogoBytes(logo.objectPath);
      return new Response(bytes, { headers: { ...contestLiveHeaders, 'content-type': 'image/png', 'content-length': String(bytes.byteLength) } });
    }
    const teamId = query.get('team');
    const [source, photo] = await Promise.all([readSharedContestLiveRoster(id), readContestPhotoMetadata(id, assetId)]);
    const team = source?.roster.teams.find(team => team.id === teamId);
    if (!team || !photo || !team.accounts.some(account => contestLivePhotoAccountHash(account) === photo.accountHash)) return fail('队伍照片不存在', 404);
    const image = await readContestPhotoBytes(id, photo);
    if (!image) return fail('队伍照片不存在', 404);
    const [latest, currentViewer, currentSource] = await Promise.all([
      sharedContestDisplayConfig(id), getContestDisplayViewer(request, id), readSharedContestLiveRoster(id),
    ]);
    authorizeContestDisplay(latest, currentViewer);
    if (!currentSource?.roster.teams.some(team => team.id === teamId &&
      team.accounts.some(account => contestLivePhotoAccountHash(account) === photo.accountHash))) return fail('队伍照片不存在', 404);
    return new Response(image, { headers: { ...contestLiveHeaders, 'content-type': 'image/webp', 'content-length': String(image.byteLength) } });
  } catch (error) {
    return error instanceof AuthError ? fail(error.message, error.status) : fail('无法读取 XCPC 大屏素材', 500);
  }
}
