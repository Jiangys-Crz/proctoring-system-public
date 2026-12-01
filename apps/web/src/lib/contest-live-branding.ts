import { prisma } from './db';
import { digestContestLiveValue } from './contest-live-access';
import type { ContestLiveTeam } from './contest-live-contract';
import { getReactionBranding } from './reaction-branding';
import { normalizeReactionOrganizationName, type LogoOrganization } from './reaction-branding-contract';
import { reactionLogoSelection } from './reaction-render-settings';
import { coalesceContestRead } from './contest-read-coalescing';

type Logo = { id: string; objectPath: string };
type RosterOrganization = Pick<ContestLiveTeam, 'organization' | 'organizationUniversity'>;
const runtime = globalThis as typeof globalThis & { contestLiveBrandingReads?: {
  settings: Map<string, ReturnType<typeof getReactionBranding>>;
  assets: Map<string, Promise<Logo[]>>;
} };
const reads = runtime.contestLiveBrandingReads ??= { settings: new Map(), assets: new Map() };

export function rosterOrganizationKey({ organization, organizationUniversity }: RosterOrganization) {
  return JSON.stringify([normalizeReactionOrganizationName(organization),
    organizationUniversity === undefined ? null : normalizeReactionOrganizationName(organizationUniversity)]);
}

export function broadcastRosterTeam(team: ContestLiveTeam) {
  const { organizationUniversity, ...publicTeam } = team;
  return organizationUniversity === undefined ? publicTeam : { ...publicTeam, organizationId: digestContestLiveValue(rosterOrganizationKey(team)) };
}

export function contestRosterLogoIds(teams: RosterOrganization[], catalog: LogoOrganization[]) {
  const byName = new Map<string, LogoOrganization[]>();
  for (const item of catalog) {
    const name = normalizeReactionOrganizationName(item.name);
    const group = byName.get(name);
    if (group) group.push(item);
    else byName.set(name, [item]);
  }
  const ids = new Map<string, string>();
  for (const [key, team] of new Map(teams.map(team => [rosterOrganizationKey(team), team]))) {
    const matches = byName.get(normalizeReactionOrganizationName(team.organization));
    if (!matches?.length) continue;
    const { logoId } = reactionLogoSelection({ version: 1, organizations: matches, defaultLogoId: null }, team.organization, {
      matchBy: team.organizationUniversity === undefined ? 'SCHOOL' : 'COLLEGE', school: team.organizationUniversity ?? null,
    });
    if (logoId) ids.set(key, logoId);
  }
  return ids;
}

export async function contestLiveOrganizationLogos(teams: RosterOrganization[]) {
  const logos = new Map<string, Logo>();
  if (!teams.some(team => team.organization)) return logos;
  const branding = await coalesceContestRead(reads.settings, 'branding', () => getReactionBranding());
  const matches = contestRosterLogoIds(teams, branding.organizations);
  const ids = [...new Set(matches.values())].sort();
  if (!ids.length) return logos;
  const assets = await coalesceContestRead(reads.assets, ids.join(','), () => prisma.reactionLogo.findMany({
    where: { id: { in: ids }, archivedAt: null },
    select: { id: true, objectPath: true },
  }));
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  for (const [key, id] of matches) {
    const asset = byId.get(id);
    if (asset) logos.set(key, asset);
  }
  return logos;
}

export async function contestRosterLogoAsset(teams: RosterOrganization[], name: string, logoId: string) {
  const matching = teams.filter(team => normalizeReactionOrganizationName(team.organization) === name);
  const logos = await contestLiveOrganizationLogos(matching);
  return [...logos.values()].find(logo => logo.id === logoId);
}
