import sharp from 'sharp';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { ensureLocalOrganizationLogo, organizationLogoLocalStorage, storeReactionAsset, reactionAssetFilename } from './reaction-presentation';
import { getStorageSettings, type StorageSettings } from './settings';
import { queueFailedMedia } from './unpublished-media';
import { UploadSecurityError } from './upload-security';
import { reactionLogoSelection, type OrganizationContext } from './reaction-render-settings';
import { defaultReactionBranding, REACTION_BRANDING_ORGANIZATION_LIMIT, REACTION_BUILTIN_BADGE_URL, type ReactionBrandingView } from './reaction-branding-contract';
import { inBatches, readAssociationLogo, readAssociationOrganizations } from './association-organization-source';

// Separate from the legacy upload mappings so historical assets and rollback remain intact.
export const REACTION_BRANDING_SETTING_KEY = 'associationOrganizationCatalog';
const entry = z.object({
  name: z.string(), kind: z.enum(['university', 'school']), sourceId: z.number(), fileId: z.number(),
  universityName: z.string(), requiresContext: z.boolean(), logoId: z.string().cuid(),
});
const schema = z.object({
  version: z.literal(1), organizations: z.array(entry),
  defaultLogoId: z.string().cuid().nullable(), syncedAt: z.string().datetime().nullable(),
});
type Catalog = z.infer<typeof schema>;
const empty = (): Catalog => ({ version: 1, organizations: [], defaultLogoId: null, syncedAt: null });
export async function getReactionBranding(client: Pick<Prisma.TransactionClient, 'systemSetting'> = prisma) {
  const row = await client.systemSetting.findUnique({ where: { key: REACTION_BRANDING_SETTING_KEY } });
  return row ? schema.parse(row.value) : empty();
}

export async function getReactionBrandingView(): Promise<ReactionBrandingView> {
  const data = await getReactionBranding();
  const preview = (id: string) => '/api/settings/reaction-branding/logos/' + id;
  return { version: 1, syncedAt: data.syncedAt, organizations: data.organizations.map(({ name, kind, universityName, logoId }) => ({
    name, kind, universityName, logoId, previewUrl: preview(logoId),
  })), defaultBadge: { logoId: data.defaultLogoId, previewUrl: data.defaultLogoId ? preview(data.defaultLogoId) : REACTION_BUILTIN_BADGE_URL },
    limit: REACTION_BRANDING_ORGANIZATION_LIMIT };
}

async function mutateCatalog(change: (value: Catalog, tx: Prisma.TransactionClient) => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        await tx.systemSetting.upsert({ where: { key: REACTION_BRANDING_SETTING_KEY }, create: { key: REACTION_BRANDING_SETTING_KEY, value: empty() }, update: {} });
        await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${REACTION_BRANDING_SETTING_KEY} FOR UPDATE`;
        const value = await getReactionBranding(tx);
        await change(value, tx);
        await tx.systemSetting.update({ where: { key: REACTION_BRANDING_SETTING_KEY }, data: { value } });
      }, { isolationLevel: 'Serializable', timeout: 30000 });
    } catch (error) {
      if (attempt < 2 && error && typeof error === 'object' && 'code' in error && ['P2034', 'P2002'].includes(String(error.code))) continue;
      throw error;
    }
  }
}

export async function selectDefaultOrganizationLogo(logoId: string | null) {
  await mutateCatalog(async value => {
    if (logoId && !value.organizations.some(item => item.logoId === logoId)) throw new UploadSecurityError('请选择官网目录中已有的组织 LOGO', 409);
    value.defaultLogoId = logoId;
  });
}

async function existingCatalogFiles(catalog: Catalog, storage: StorageSettings) {
  const logoIds = [...new Set(catalog.organizations.map(item => item.logoId))];
  const entries = await prisma.reactionLogo.findMany({
    where: { id: { in: logoIds }, archivedAt: null }, select: { id: true, objectPath: true },
  });
  const localStorage = organizationLogoLocalStorage(storage);
  const byId = new Map(await inBatches(entries, async row => {
    let local: boolean;
    try {
      local = await ensureLocalOrganizationLogo(row.objectPath, storage);
    } catch (error) {
      if (storage.provider !== 'S3') throw error;
      // During sync the official file ID is a second source for a missing
      // local copy if the old bucket is unavailable. Local I/O errors still fail.
      local = await ensureLocalOrganizationLogo(row.objectPath, localStorage);
    }
    return [row.id, { ...row, local }] as const;
  }));
  const files = new Map<number, { id: string; objectPath: string; local: boolean }>();
  for (const item of catalog.organizations) {
    const logo = byId.get(item.logoId);
    if (logo && (!files.has(item.fileId) || logo.local)) files.set(item.fileId, logo);
  }
  return files;
}

async function syncCatalog(actor: string) {
  const [before, storage] = await Promise.all([getReactionBranding(), getStorageSettings()]);
  // Existing objects can be copied from the previous storage even when the
  // association directory is unreachable. Published identifiers stay valid.
  const existing = await existingCatalogFiles(before, storage);
  const rows = await readAssociationOrganizations();
  const fileIds = [...new Set(rows.map(item => item.fileId))];
  const local = organizationLogoLocalStorage(storage);
  const staged = new Map<number, string>();
  try {
    await inBatches(fileIds.filter(id => !existing.get(id)?.local), async fileId => {
      const previous = existing.get(fileId);
      const file = await readAssociationLogo(fileId);
      const { path } = await storeReactionAsset('logo-library', file, 'logo', {
        storage: local, officialLogo: true, officialLogoPath: previous?.objectPath,
      });
      // A repaired path already belongs to its original row, even if this
      // catalog refresh loses a race or fails before committing.
      if (!previous) staged.set(fileId, path);
    });
    await mutateCatalog(async (value, tx) => {
      if (value.syncedAt !== before.syncedAt) throw new UploadSecurityError('组织目录刚刚由其他任务更新，请刷新', 409);
      const defaultOrg = value.organizations.find(item => item.logoId === value.defaultLogoId);
      const ids = new Map([...existing].map(([fileId, row]) => [fileId, row.id]));
      const firstByFile = new Map(rows.map(row => [row.fileId, row]));
      const entries = [...staged];
      for (let index = 0; index < entries.length; index += 200) {
        const batch = entries.slice(index, index + 200);
        await tx.reactionLogo.createMany({ data: batch.map(([fileId, objectPath]) => {
          const name = firstByFile.get(fileId)!.name;
          return { label: name, schoolName: name, objectPath, createdById: actor };
        }) });
        const created = await tx.reactionLogo.findMany({ where: { objectPath: { in: batch.map(([, path]) => path) } },
          select: { id: true, objectPath: true } });
        const byPath = new Map(created.map(logo => [logo.objectPath, logo.id]));
        for (const [fileId, path] of batch) {
          const logoId = byPath.get(path);
          if (!logoId) throw new Error('组织 LOGO 入库失败');
          ids.set(fileId, logoId);
        }
      }
      value.organizations = rows.map(row => ({ ...row, logoId: ids.get(row.fileId)! }));
      value.defaultLogoId = defaultOrg ? value.organizations.find(item => item.kind === defaultOrg.kind && item.sourceId === defaultOrg.sourceId)?.logoId ?? null : null;
      value.syncedAt = new Date().toISOString();
    });
  } catch (error) {
    await queueFailedMedia([...staged.values()], local, undefined, actor);
    throw error;
  }
}

let activeSync: Promise<void> | undefined;
export function syncOrganizationCatalog(actor: string) {
  activeSync ??= syncCatalog(actor).finally(() => { activeSync = undefined; });
  return activeSync;
}

let verifiedLocalCatalog: string | undefined;

export async function refreshOrganizationCatalogIfDue() {
  const catalog = await getReactionBranding();
  const actor = 'association-organization-sync';
  if (!catalog.syncedAt || Date.now() - Date.parse(catalog.syncedAt) >= 86400000) {
    await syncOrganizationCatalog(actor);
    return;
  }
  const storage = await getStorageSettings();
  const revision = JSON.stringify([catalog.syncedAt, storage.provider, storage.localUploadDir]);
  if (verifiedLocalCatalog === revision) return;
  const existing = await existingCatalogFiles(catalog, storage);
  if (catalog.organizations.some(item => !existing.get(item.fileId)?.local)) {
    await syncOrganizationCatalog(actor);
  } else {
    verifiedLocalCatalog = revision;
  }
}

export async function resolveReactionBrandingLogo(organizationName: string | null, context?: OrganizationContext) {
  const value = await getReactionBranding();
  const selected = reactionLogoSelection(value, organizationName, context);
  const candidates = [selected, ...(selected.basis === 'system-organization' ? [reactionLogoSelection({ ...value, organizations: [] }, organizationName)] : [])];
  for (const candidate of candidates) {
    if (!candidate.logoId) continue;
    const row = await prisma.reactionLogo.findUnique({ where: { id: candidate.logoId }, select: { id: true, objectPath: true, archivedAt: true } });
    if (!row || row.archivedAt) continue;
    reactionAssetFilename('logo-library', row.objectPath);
    return { ...candidate, path: row.objectPath };
  }
  return reactionLogoSelection(defaultReactionBranding(), organizationName) as ReturnType<typeof reactionLogoSelection> & { path?: string };
}

let builtinBadge: Promise<Buffer> | undefined;
/** Fixed neutral artwork is both the System preview and the actual generator input. */
export function readBuiltinReactionBadge(): Promise<Buffer> {
  builtinBadge ??= sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><circle cx="256" cy="256" r="232" fill="#f8fafc" stroke="#334155" stroke-width="18"/><circle cx="256" cy="256" r="208" fill="none" stroke="#94a3b8" stroke-width="4"/><path d="M112 214l144-86 144 86H112zm32 24h32v112h-32zm64 0h32v112h-32zm64 0h32v112h-32zm64 0h32v112h-32zM120 366h272v24H120z" fill="#475569"/><path d="M256 160v20" stroke="#f8fafc" stroke-width="12" stroke-linecap="round"/></svg>')).png().toBuffer();
  return builtinBadge;
}
