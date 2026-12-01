import { prisma } from './db';
import { getReactionBranding } from './reaction-branding';
import { REACTION_BRANDING_ORGANIZATION_LIMIT } from './reaction-branding-contract';

/** Preserve the read contract of older exam clients using the current official directory. */
export async function listReactionLogos(examId: string) {
  const catalog = await getReactionBranding();
  const names = new Map<string, string>();
  for (const item of catalog.organizations) if (!names.has(item.logoId)) names.set(item.logoId, item.name);
  const images = await prisma.reactionLogo.findMany({
    where: { id: { in: [...names.keys()] }, archivedAt: null },
    select: { id: true, createdAt: true },
    orderBy: { label: 'asc' },
  });
  const items = images.map(row => ({
    id: row.id, label: names.get(row.id)!, schoolName: names.get(row.id)!, createdAt: row.createdAt,
    archived: false, canArchive: false, previewUrl: `/api/exams/${encodeURIComponent(examId)}/reactions/logo-library/${row.id}`,
  }));
  return { items, total: items.length, limit: REACTION_BRANDING_ORGANIZATION_LIMIT };
}
