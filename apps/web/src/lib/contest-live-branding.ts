import { prisma } from './db';
import { getReactionBranding } from './reaction-branding';
import { normalizeReactionOrganizationName } from './reaction-branding-contract';
import { coalesceContestRead } from './contest-read-coalescing';

type Logo = { id: string; objectPath: string };
const runtime = globalThis as typeof globalThis & { contestLiveBrandingReads?: {
  settings: Map<string, ReturnType<typeof getReactionBranding>>;
  assets: Map<string, Promise<Logo[]>>;
} };
const reads = runtime.contestLiveBrandingReads ??= { settings: new Map(), assets: new Map() };

export async function contestLiveOrganizationLogos(organizations: string[]) {
  const names = new Set(organizations.map(normalizeReactionOrganizationName).filter(Boolean));
  if (!names.size) return new Map<string, Logo>();
  const branding = await coalesceContestRead(reads.settings, 'branding', () => getReactionBranding());
  const matches = branding.organizations.filter(item => names.has(item.name));
  if (!matches.length) return new Map<string, Logo>();
  const ids = [...new Set(matches.map(item => item.logoId))].sort();
  const assets = await coalesceContestRead(reads.assets, ids.join(','), () => prisma.reactionLogo.findMany({
    where: { id: { in: ids }, archivedAt: null },
    select: { id: true, objectPath: true },
  }));
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const logos = new Map<string, Logo>();
  for (const match of matches) {
    const asset = byId.get(match.logoId);
    if (asset) logos.set(match.name, asset);
  }
  return logos;
}
