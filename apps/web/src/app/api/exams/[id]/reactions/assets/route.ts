import { prisma } from '@/lib/db';
import { ok, options } from '@/lib/http';
import { acquireUploadSlot, boundedUploadForm, consumeRateLimit, UploadSecurityError } from '@/lib/upload-security';
import { REACTION_ASSET_MAX_BYTES, reactionAssetKey, readReactionAsset, storeReactionAsset } from '@/lib/reaction-presentation';
import { getStorageSettings } from '@/lib/settings';
import { queueUnpublishedMedia } from '@/lib/unpublished-media';
import { reactionRouteError, requireReactionAdmin } from '../_shared';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let release: (() => void) | undefined;
  try {
    const { id } = await context.params;
    const user = await requireReactionAdmin(id, request);
    await consumeRateLimit(`reaction-assets:${id}:${user.id}`, 15);
    release = acquireUploadSlot();
    const form = await boundedUploadForm(request, REACTION_ASSET_MAX_BYTES + 16384);
    const file = form.get('file'), kind = form.get('kind');
    if (!(file instanceof File) || form.getAll('file').length !== 1) throw new UploadSecurityError('请选择一张图片');
    if (kind === 'logo') throw new UploadSecurityError('组织 LOGO 由协会官网同步，请在「系统设置 → 组织管理」查看', 410);
    if (kind !== 'background') throw new UploadSecurityError('此入口仅允许上传背景图片');
    const storage = await getStorageSettings();
    const asset = await storeReactionAsset(id, file, kind, { signal: request.signal, storage });
    if (!await prisma.exam.count({ where: { id } })) {
      await queueUnpublishedMedia(prisma, [asset.path], storage, id, user.id, true);
      throw new UploadSecurityError('考试不存在', 404);
    }
    return ok(asset, { headers: { 'cache-control': 'private, no-store' } });
  } catch (error) { return reactionRouteError(error); }
  finally { release?.(); }
}
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    await requireReactionAdmin(id);
    const key = reactionAssetKey(id, new URL(request.url).searchParams.get('asset') || '');
    const data = await readReactionAsset(id, key);
    return new Response(new Uint8Array(data), { headers: {
      'content-type': 'image/png', 'content-length': String(data.length),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'content-disposition': 'inline; filename="reaction-asset.png"'
    } });
  } catch (error) { return reactionRouteError(error); }
}
export const OPTIONS = options;
