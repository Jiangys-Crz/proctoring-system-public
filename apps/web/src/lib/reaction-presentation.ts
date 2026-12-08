import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { getStorageSettings, type StorageSettings } from './settings';
import { readStoredImage, StoredImageReadError } from './stored-image-read';
import { processMedia } from './media-processing';
import { storeBuffer } from './storage';
import { UploadSecurityError } from './upload-security';
import { prisma } from './db';

export const REACTION_ASSET_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;
const assetName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/;
const assetPath = z.string().max(240).regex(/^reactions\/[a-zA-Z0-9_-]+\/assets\/[0-9a-f-]+\.png$/);
const logoReference = { path: assetPath.optional(), logoId: z.string().cuid().optional() };
const oneLogoReference = (value: { path?: string; logoId?: string }) => Boolean(value.path) !== Boolean(value.logoId);
export type ReactionLogoReference = { path?: string; logoId?: string };
export const ReactionPresentationSchema = z.object({
  version: z.literal(1).default(1),
  fontPreset: z.enum(['broadcast', 'classic']).default('broadcast'),
  backgroundPath: assetPath.optional(), defaultLogoPath: assetPath.optional(), defaultLogoId: z.string().cuid().optional(),
  teamLogos: z.array(z.object({ teamId: z.string().min(1).max(100), ...logoReference }).strict().refine(oneLogoReference, '组织 LOGO 必须选择素材库或旧版素材中的一种')).max(200).default([]),
  schoolLogos: z.array(z.object({ schoolName: z.string().trim().min(1).max(200), ...logoReference }).strict().refine(oneLogoReference, '组织 LOGO 必须选择素材库或旧版素材中的一种')).max(100).default([])
}).strict().refine(value => new Set(value.schoolLogos.map(item => item.schoolName)).size === value.schoolLogos.length, '每个学校名称只能绑定一个组织 LOGO')
  .refine(value => new Set(value.teamLogos.map(item => item.teamId)).size === value.teamLogos.length, '每个队伍只能绑定一个组织 LOGO')
  .refine(value => !value.defaultLogoPath || !value.defaultLogoId, '默认组织 LOGO 只能选择一种来源');
export type ReactionPresentation = z.infer<typeof ReactionPresentationSchema>;
export const defaultReactionPresentation = (): ReactionPresentation => ({ version: 1, fontPreset: 'broadcast', teamLogos: [], schoolLogos: [] });

export function reactionAssetKey(examId: string, filename: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(examId) || !assetName.test(filename)) throw new UploadSecurityError('素材不存在', 404);
  return `reactions/${examId}/assets/${filename}`;
}
export function reactionAssetFilename(examId: string, key: string) {
  const filename = key.slice(`reactions/${examId}/assets/`.length);
  if (reactionAssetKey(examId, filename) !== key) throw new UploadSecurityError('只能使用本场考试上传的素材', 400);
  return filename;
}
export function reactionPresentationFromJson(value: unknown, examId: string) {
  const parsed = ReactionPresentationSchema.safeParse(value);
  if (!parsed.success) return defaultReactionPresentation();
  try { presentationPaths(parsed.data).forEach(key => reactionAssetFilename(examId, key)); return parsed.data; }
  catch { return defaultReactionPresentation(); }
}
function presentationPaths(value: ReactionPresentation) {
  return [...new Set([value.backgroundPath, value.defaultLogoPath, ...value.teamLogos.map(item => item.path), ...value.schoolLogos.map(item => item.path)].filter((key): key is string => Boolean(key)))];
}
function presentationLibraryBindings(value: ReactionPresentation) {
  return new Map<string, string>([
    ...value.teamLogos.filter(item => item.logoId).map(item => [`team:${item.teamId}`, item.logoId!] as [string, string]),
    ...value.schoolLogos.filter(item => item.logoId).map(item => [`school:${item.schoolName}`, item.logoId!] as [string, string]),
    ...(value.defaultLogoId ? [['default', value.defaultLogoId] as [string, string]] : [])
  ]);
}

/** Archived library entries remain available to render their existing bindings. */
export async function resolveReactionLogoAsset(examId: string, reference?: ReactionLogoReference | null) {
  if (!reference?.path && !reference?.logoId) return null;
  if (!oneLogoReference(reference)) throw new UploadSecurityError('组织 LOGO 来源不正确');
  if (reference.path) {
    reactionAssetFilename(examId, reference.path);
    return { path: reference.path, archived: false };
  }
  const row = await prisma.reactionLogo.findUnique({ where: { id: reference.logoId! }, select: { id: true, objectPath: true, archivedAt: true } });
  if (!row) return null;
  reactionAssetFilename('logo-library', row.objectPath);
  return { path: row.objectPath, logoId: row.id, archived: Boolean(row.archivedAt) };
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

export function organizationLogoLocalStorage({ localUploadDir }: StorageSettings): StorageSettings {
  return { provider: 'LOCAL', localUploadDir, s3: { region: 'auto', forcePathStyle: true } };
}

function localFileMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function s3ObjectMissing(error: unknown) {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.$metadata?.httpStatusCode === 404 && (e.name === 'NoSuchKey' || e.name === 'NotFound');
}

async function readPng(key: string, storage?: StorageSettings) {
  const data = await readStoredImage(key, REACTION_ASSET_MAX_BYTES, storage);
  if (!data.subarray(0, pngSignature.length).equals(pngSignature)) throw new UploadSecurityError('素材无效，请重新上传', 400);
  return data;
}

/** Preserve the original key and bytes so that even archived exam bindings survive migration. */
async function copyLegacyLogo(key: string, filename: string, storage: StorageSettings, replaceIncomplete: boolean) {
  const data = await readPng(key, storage);
  if (!data.subarray(-pngEnd.length).equals(pngEnd)) throw new UploadSecurityError('组织 LOGO 文件不完整', 400);
  await processMedia(async () => {
    try {
      await sharp(data, { limitInputPixels: MAX_PIXELS, failOn: 'warning' }).raw().toBuffer();
    } catch { throw new UploadSecurityError('组织 LOGO 文件无法解码', 400); }
  });
  await storeBuffer(data, { prefix: 'reactions/logo-library/assets', filename, contentType: 'image/png', stableName: true, immutable: !replaceIncomplete }, organizationLogoLocalStorage(storage));
  return data;
}

/** A catalog refresh checks only the PNG boundaries for already local files. */
async function localLogoState(key: string, storage: StorageSettings) {
  try {
    const root = await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), storage.localUploadDir || './uploads'));
    const file = await realpath(path.join(root, key));
    if (!file.startsWith(root + path.sep)) throw new UploadSecurityError('素材存储路径无效', 403);
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new UploadSecurityError('素材存储路径无效', 400);
      if (info.size < pngSignature.length + pngEnd.length || info.size > REACTION_ASSET_MAX_BYTES) return 'incomplete';
      const head = Buffer.alloc(pngSignature.length), tail = Buffer.alloc(pngEnd.length);
      await handle.read(head, 0, head.length, 0);
      await handle.read(tail, 0, tail.length, info.size - tail.length);
      return head.equals(pngSignature) && tail.equals(pngEnd) ? 'complete' : 'incomplete';
    } finally { await handle.close(); }
  } catch (error) {
    if (localFileMissing(error)) return 'missing';
    throw error;
  }
}

export async function ensureLocalOrganizationLogo(key: string, storage: StorageSettings): Promise<boolean> {
  const filename = reactionAssetFilename('logo-library', key);
  const state = await localLogoState(key, storage);
  if (state === 'complete') return true;
  if (storage.provider !== 'S3') return false;
  try { await copyLegacyLogo(key, filename, storage, state === 'incomplete'); return true; }
  catch (error) { if (s3ObjectMissing(error)) return false; throw error; }
}

/** Bounded, authorized callers only. The URL never chooses a raw storage key. */
export async function readReactionAsset(examId: string, key: string, storage?: StorageSettings) {
  const filename = reactionAssetFilename(examId, key);
  try {
    if (examId !== 'logo-library') return await readPng(key, storage);
    const settings = storage ?? await getStorageSettings();
    try {
      const data = await readPng(key, organizationLogoLocalStorage(settings));
      if (!data.subarray(-pngEnd.length).equals(pngEnd)) throw new UploadSecurityError('组织 LOGO 文件不完整', 400);
      return data;
    } catch (error) {
      if (settings.provider !== 'S3') throw error;
      if (localFileMissing(error)) return await copyLegacyLogo(key, filename, settings, false);
      // Only malformed or empty image data qualifies for replacement. A local
      // permission error, directory, read timeout, or unsafe path must surface.
      const invalidImage = error instanceof UploadSecurityError && error.status === 400
        || error instanceof StoredImageReadError && (error.status === 404 || error.status === 413);
      if (!invalidImage || await localLogoState(key, settings) !== 'incomplete') throw error;
      return await copyLegacyLogo(key, filename, settings, true);
    }
  }
  catch (error) {
    if (error instanceof StoredImageReadError) throw new UploadSecurityError(error.message, error.status);
    if (error && typeof error === 'object' && ('code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code)) || '$metadata' in error && (error.$metadata as { httpStatusCode?: number })?.httpStatusCode === 404)) throw new UploadSecurityError('素材不存在，请重新上传', 404);
    throw error;
  }
}
export async function validateReactionPresentationAssets(examId: string, value: ReactionPresentation) {
  // Sequential bounded reads avoid decoding/loading a hundred files at once.
  for (const key of presentationPaths(value)) await readReactionAsset(examId, key);
  const bindings = presentationLibraryBindings(value);
  if (bindings.size) {
    const previous = await prisma.reactionConfig.findUnique({ where: { examId }, select: { presentation: true } });
    const previousBindings = presentationLibraryBindings(reactionPresentationFromJson(previous?.presentation, examId));
    const entries = await prisma.reactionLogo.findMany({ where: { id: { in: [...new Set(bindings.values())] } }, select: { id: true, objectPath: true, archivedAt: true } });
    const byId = new Map(entries.map(item => [item.id, item]));
    for (const [binding, id] of bindings) {
      const entry = byId.get(id);
      if (!entry) throw new UploadSecurityError('选择的组织 LOGO 不存在，请刷新素材库');
      if (entry.archivedAt && previousBindings.get(binding) !== id) throw new UploadSecurityError('该组织 LOGO 已归档，请选择其他素材；已有绑定可以继续使用', 409);
    }
    for (const entry of entries) await readReactionAsset('logo-library', entry.objectPath);
  }
}

export async function storeReactionAsset(examId: string, file: File, kind: 'background' | 'logo', options: { storage?: StorageSettings; signal?: AbortSignal; officialLogo?: boolean; officialLogoPath?: string } = {}) {
  const library = examId === 'logo-library';
  const restore = options.officialLogoPath !== undefined;
  if (restore && (!library || kind !== 'logo' || !options.officialLogo)) throw new UploadSecurityError('只能按原路径恢复官网组织 LOGO', 400);
  const filename = restore ? reactionAssetFilename('logo-library', options.officialLogoPath!) : `${randomUUID()}.png`;
  reactionAssetKey(examId, filename);
  const mimeFormats: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };
  if (options.officialLogo) mimeFormats['image/gif'] = 'gif';
  if (!mimeFormats[file.type] || file.size === 0) throw new UploadSecurityError('仅支持 PNG、JPEG、WebP 图片');
  if (options.officialLogo && file.size > 32 * 1024 ** 2) throw new UploadSecurityError('官网 LOGO 超过 32 MiB', 413);
  if (!options.officialLogo && file.size > REACTION_ASSET_MAX_BYTES) throw new UploadSecurityError('图片不能超过 4 MiB', 413);
  const image = await processMedia(async () => {
    try {
      const input = Buffer.from(await file.arrayBuffer());
      const decoder = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'warning', animated: false });
      const metadata = await decoder.metadata();
      if (metadata.format !== mimeFormats[file.type] || !metadata.width || !metadata.height || metadata.width * metadata.height > MAX_PIXELS || metadata.width > 8192 || metadata.height > 8192 || (!options.officialLogo && (metadata.pages || 1) !== 1)) throw new Error('Invalid image');
      const limit = kind === 'background' ? 1920 : 1024;
      // Re-encoding strips EXIF, external metadata and appended non-image bytes.
      return await decoder.rotate().resize({ width: limit, height: limit, fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer();
    } catch {
      throw new UploadSecurityError(options.officialLogo
        ? '官网 LOGO 无法解码或超过图片尺寸限制'
        : '图片无法解码，或超过 1600 万像素，请上传静态 PNG、JPEG、WebP');
    }
  }, options.signal);
  if (image.length > REACTION_ASSET_MAX_BYTES) throw new UploadSecurityError('处理后的图片超过 4 MiB，请降低图片尺寸', 413);
  const destination = library ? organizationLogoLocalStorage(options.storage ?? await getStorageSettings()) : options.storage;
  const stored = await storeBuffer(image, { filename, contentType: 'image/png', prefix: `reactions/${examId}/assets`, stableName: true, immutable: !restore }, destination);
  return { path: stored.objectPath, assetId: filename, previewUrl: `/api/exams/${encodeURIComponent(examId)}/reactions/assets?asset=${filename}` };
}
