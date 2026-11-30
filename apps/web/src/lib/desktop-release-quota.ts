import { prisma } from './db';

export const desktopReleaseBudget = 'desktop-release-total';
export const desktopReleaseReservation = (id: string) => `desktop-release:${id}`;
export const desktopArtifactFilename = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(partial|exe|dmg|zip)$/;
export const desktopAssetPrefix = 'desktop.asset.';
export const desktopActivePrefix = 'desktop.active.';
export const desktopPublishedPrefix = 'desktop.published.';

export async function desktopArtifactReferences(id?: string) {
  const rows = await prisma.systemSetting.findMany({
    where: { OR: [{ key: { startsWith: desktopActivePrefix } }, ...(id
      ? [{ key: { in: [desktopAssetPrefix + id, desktopPublishedPrefix + id] } }]
      : [desktopAssetPrefix, desktopPublishedPrefix].map(prefix => ({ key: { startsWith: prefix } }))) ] },
    select: { key: true, value: true },
  });
  const references = new Set<string>();
  for (const row of rows) {
    if (row.key.startsWith(desktopAssetPrefix)) references.add(row.key.slice(desktopAssetPrefix.length));
    else if (row.key.startsWith(desktopPublishedPrefix)) references.add(row.key.slice(desktopPublishedPrefix.length));
    else if (row.value && typeof row.value === 'object') {
      const release = row.value as { installer?: { id?: unknown }; update?: { id?: unknown } };
      for (const asset of [release.installer, release.update]) if (typeof asset?.id === 'string') references.add(asset.id);
    }
  }
  return references;
}

export async function desktopArtifactHasReferences(objectPath: string) {
  const match = desktopArtifactFilename.exec(objectPath);
  return !match || (await desktopArtifactReferences(match[1])).has(match[1]);
}

/** Call after the staged or published file is absent. A retried deletion can
 * retire the same reservation again without crediting the budget twice. */
export async function releaseDesktopArtifactQuota(objectPath: string) {
  const match = desktopArtifactFilename.exec(objectPath);
  if (!match) return;
  const key = desktopReleaseReservation(match[1]);
  await prisma.$transaction(async tx => {
    const reservation = await tx.uploadReservation.findUnique({ where: { id: key }, select: { bytes: true } });
    if (!reservation?.bytes) return;
    const deleted = await tx.uploadReservation.deleteMany({ where: { id: key, bytes: reservation.bytes } });
    if (deleted.count) await tx.uploadBudget.updateMany({ where: { scope: desktopReleaseBudget, bytes: { gte: reservation.bytes } },
      data: { bytes: { decrement: reservation.bytes } } });
  });
}
