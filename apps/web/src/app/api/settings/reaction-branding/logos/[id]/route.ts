import sharp from 'sharp';
import { z } from 'zod';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { fail, options } from '@/lib/http';
import { prisma } from '@/lib/db';
import { createMediaProcessingQueue } from '@/lib/media-processing';
import { readReactionAsset } from '@/lib/reaction-presentation';
import { readBuiltinReactionBadge } from '@/lib/reaction-branding';
import { UploadSecurityError } from '@/lib/upload-security';

const processThumbnail = createMediaProcessingQueue(2, 48);
const thumbnails = new Map<string, Promise<Buffer>>();
function thumbnail(key: string, read: () => Promise<Buffer>) {
  const cached = thumbnails.get(key);
  if (cached) return cached;
  if (thumbnails.size >= 128) thumbnails.delete(thumbnails.keys().next().value!);
  // Source reads and decodes both run inside the queue. Immutable asset paths also
  // allow simultaneous viewers to share a single conversion.
  const task = processThumbnail(async () => {
    let source: Buffer;
    try { source = await read(); }
    catch (error) {
      // Each storage read has its own deadline. A transient timeout on a busy
      // first visit gets one retry within the same bounded slot.
      if (!(error instanceof UploadSecurityError) || error.status !== 503) throw error;
      source = await read();
    }
    return sharp(source, { limitInputPixels: 16 * 1024 * 1024 })
      .resize(128, 128, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
  }, () => new UploadSecurityError('组织 LOGO 预览繁忙，请稍后重试', 429));
  thumbnails.set(key, task);
  void task.catch(() => { if (thumbnails.get(key) === task) thumbnails.delete(key); });
  return task;
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireSuperAdmin();
    const { id } = await context.params;
    const size = new URL(request.url).searchParams.get('size');
    if (size !== null && size !== 'thumbnail') return fail('组织 LOGO 预览尺寸无效', 400);
    let objectPath: string | undefined;
    if (id !== 'builtin') {
      if (!z.string().cuid().safeParse(id).success) return fail('组织 LOGO 不存在', 404);
      const entry = await prisma.reactionLogo.findUnique({ where: { id }, select: { objectPath: true } });
      if (!entry) return fail('组织 LOGO 不存在', 404);
      objectPath = entry.objectPath;
    }
    const read = () => objectPath ? readReactionAsset('logo-library', objectPath) : readBuiltinReactionBadge();
    if (size === 'thumbnail') {
      const etag = `W/"organization-${id}-128-v1"`;
      const headers = {
        'cache-control': 'private, no-cache, must-revalidate',
        vary: 'Cookie', etag,
        'content-type': 'image/webp', 'x-content-type-options': 'nosniff',
      };
      const validated = request.headers.get('if-none-match')?.split(',').some(value => {
        const tag = value.trim();
        return tag === '*' || tag.replace(/^W\//, '') === etag.slice(2);
      });
      if (validated) return new Response(null, { status: 304, headers });
      const data = await thumbnail(objectPath || id, read);
      return new Response(new Uint8Array(data), { headers: { ...headers, 'content-length': String(data.length) } });
    }
    const data = await read();
    return new Response(new Uint8Array(data), { headers: { 'content-type': 'image/png', 'content-length': String(data.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline; filename="organization-logo.png"' } });
  } catch (error) {
    if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
    return fail('组织 LOGO 读取失败', 500);
  }
}
export const OPTIONS = options;
