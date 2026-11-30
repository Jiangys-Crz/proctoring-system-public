import { prisma } from '@/lib/db';
import { createHash } from 'node:crypto';
import { createRequestAdmission } from '@/lib/request-admission';
import { holdAttachment } from '@/lib/attachment-admission';
import { QA_IMAGE_MAX_BYTES, readableQaImage } from '@/lib/qa-image-assets';
import { readStoredImage, StoredImageReadError } from '@/lib/stored-image-read';

export const runtime = 'nodejs';
const shared = globalThis as typeof globalThis & { qaAssetAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.qaAssetAdmission ??= createRequestAdmission(2, 16, 3000);
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  let release: (() => void) | undefined;
  try {
    const { id } = await context.params;
    const params = new URL(request.url).searchParams;
    const draftKey = params.get('asset');
    const key = draftKey ?? params.get('key') ?? '';
    if (!/^[a-f0-9-]{36}$/i.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(key)) return new Response(null, { status: 404 });
    release = await acquire(request.signal);
    const draft = draftKey === null ? null : await readableQaImage(id, key);
    const asset = draftKey === null
      ? await prisma.legacyQaImage.findFirst({ where: { id, accessKeyHash: createHash('sha256').update(key).digest('hex'), expiresAt: { gt: new Date() } }, select: { bytes: true, byteSize: true } })
      : draft ? { bytes: await readStoredImage(draft.objectPath, QA_IMAGE_MAX_BYTES, draft.storage) } : null;
    if (!asset) return new Response(null, { status: 404 });
    let offset = 0, data: Uint8Array | null = asset.bytes;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!data) return;
        const end = Math.min(data.length, offset + 65536);
        if (offset < end) { controller.enqueue(data.subarray(offset, end)); offset = end; }
        if (offset === data.length) { controller.close(); data = null; }
      }, cancel() { data = null; },
    });
    const response = new Response(body, { headers: { 'Content-Type': 'image/webp', 'Content-Length': String(asset.bytes.byteLength),
      'Cache-Control': draft && !draft.attachedAt ? 'private, no-store' : 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Access-Control-Allow-Origin': '*' } });
    const streamed = holdAttachment(response, request.signal, release);
    release = undefined;
    return streamed;
  } catch (error) {
    if (error instanceof StoredImageReadError && error.status < 500) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    if (error && typeof error === 'object' && ('code' in error && error.code === 'ENOENT' || '$metadata' in error && (error.$metadata as { httpStatusCode?: number })?.httpStatusCode === 404)) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3' } });
  }
  finally { release?.(); }
}
