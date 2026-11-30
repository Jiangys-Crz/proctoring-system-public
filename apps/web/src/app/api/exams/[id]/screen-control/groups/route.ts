import { admitAuxiliaryUpload, boundedUploadForm, UploadSecurityError } from '@/lib/upload-security';
import { fail, ok, options } from '@/lib/http';
import { createScreenControlGroup } from '@/lib/screen-control';
import { normalizeScreenControlImage } from '@/lib/screen-control-images';
import { ScreenControlError, ScreenControlGroupNameSchema, SCREEN_CONTROL_MAX_GROUP_BYTES, validateScreenUploadSizes } from '@/lib/screen-control-policy';
import { requireScreenControlAdmin, screenControlRouteError } from '@/lib/screen-control-route';
import { storeBuffer } from '@/lib/storage';
import { getStorageSettings, type StorageSettings } from '@/lib/settings';
import { queueFailedMedia } from '@/lib/unpublished-media';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';

const shared = globalThis as typeof globalThis & { screenGroupUploadAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireGroupUpload = shared.screenGroupUploadAdmission ??= createRequestAdmission(2, 16, 5000);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const uploaded: string[] = [];
  let release: (() => void) | undefined;
  let destination: { storage: StorageSettings; examId: string; actor: string } | undefined;
  try {
    const { id } = await context.params;
    const user = await requireScreenControlAdmin(id, request);
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > SCREEN_CONTROL_MAX_GROUP_BYTES + 1024 * 1024) throw new ScreenControlError('每组图片总大小不能超过 80MB', 413);
    const account = await admitAuxiliaryUpload(`admin:${user.id}:exam:${id}`, 30);
    release = await acquireGroupUpload(request.signal);
    const form = await boundedUploadForm(request, 81 * 1024 * 1024);
    const name = ScreenControlGroupNameSchema.safeParse(form.get('name'));
    if (!name.success) throw new ScreenControlError('请输入图片组名称（最多 120 字）');
    const entries = form.getAll('files');
    if (entries.some((file) => !(file instanceof File))) throw new ScreenControlError('请上传有效图片文件');
    const files = entries as File[];
    validateScreenUploadSizes(files.map((file) => file.size));
    const storage = await getStorageSettings();
    destination = { storage, examId: id, actor: user.id };
    const images = [];
    for (const file of files) {
      const normalized = await normalizeScreenControlImage(Buffer.from(await file.arrayBuffer()), request.signal);
      validateScreenUploadSizes([...images.map((image) => image.byteSize), normalized.byteSize]);
      await account(normalized.byteSize);
      const stored = await storeBuffer(normalized.buffer, { filename: 'image.webp', contentType: normalized.contentType, prefix: `screen-control/${id}` }, storage);
      uploaded.push(stored.objectPath);
      const { buffer: _buffer, ...metadata } = normalized;
      images.push({ ...metadata, name: (file.name || '图片').slice(0, 255), objectPath: stored.objectPath });
    }
    const group = await createScreenControlGroup(id, name.data, images, user.id);
    return ok(group, { status: 201 });
  } catch (error) {
    if (destination) await queueFailedMedia(uploaded, destination.storage, destination.examId, destination.actor);
    if (isRequestAdmissionError(error)) {
      const response = fail(request.signal.aborted ? '上传已取消，请重试' : '图片组上传服务繁忙，请稍后重试', request.signal.aborted ? 408 : 503);
      if (!request.signal.aborted) response.headers.set('Retry-After', '2');
      return response;
    }
    if (error instanceof UploadSecurityError) return new Response(JSON.stringify({ ok: false, message: error.message }), { status: error.status, headers: { 'content-type': 'application/json' } });
    return screenControlRouteError(error);
  } finally { release?.(); }
}

export const OPTIONS = options;
