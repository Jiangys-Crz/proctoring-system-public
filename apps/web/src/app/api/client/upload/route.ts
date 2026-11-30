import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { prisma } from '@/lib/db';
import { clientSessionTokenFromRequest, hashClientSessionToken } from '@/lib/client-auth';
import { storeBuffer, storeFile, deleteStoredObject } from '@/lib/storage';
import { options, fail, ok, toErrorMessage } from '@/lib/http';
import { mediaUploadIdentity } from '@/lib/media-upload-policy';
import { hashUploadTicket, consumeRateLimit, reserveUploadBytes, UploadSecurityError } from '@/lib/upload-security';
import { validateMedia, validateVideoFile } from '@/lib/media-validation';
import { readMaterialUpload } from '@/lib/material-upload-body';
import { isPublicTestExam } from '@/lib/public-test';
import { queueFileDeletion, deletionStorage, mediaHasReferences } from '@/lib/file-deletion';
import { getStorageSettings } from '@/lib/settings';
import { acquireMaterialUploadSlot } from '@/lib/upload-admission';
import { withMediaSegmentWrite } from '@/lib/media-segment-write';
import type { MaterialUploadGrant, Prisma } from '@prisma/client';

const materialFields = z.object({
  examId: z.string().min(1),
  candidateId: z.string().optional(),
  channel: z.enum(['IDENTITY_PHOTO', 'ROOM_VIDEO']),
  uploadId: z.string().min(1).max(160).regex(/^[a-zA-Z0-9_-]+$/).optional(),
});
const MB = 1024 * 1024;

async function activeGrant(grant: MaterialUploadGrant, client: Pick<Prisma.TransactionClient, 'materialUploadGrant' | 'pairingSession'> = prisma) {
  const current = await client.materialUploadGrant.findUnique({ where: { id: grant.id } });
  const now = new Date();
  if (!current || current.consumedAt || current.expiresAt <= now || current.tokenHash !== grant.tokenHash
    || current.examId !== grant.examId || current.candidateId !== grant.candidateId || current.pairingId !== grant.pairingId) return false;
  const pair = await client.pairingSession.findUnique({ where: { id: current.pairingId } });
  return Boolean(pair && !pair.claimedAt && pair.expiresAt > now && pair.purpose === 'INITIAL');
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  let upload: Awaited<ReturnType<typeof readMaterialUpload>> | undefined;
  try {
    const ticket = request.headers.get('x-proctor-upload-ticket') || '';
    if (!ticket) {
      // Acknowledge old clients' queued recordings without reading or storing their bodies.
      const token = clientSessionTokenFromRequest(request);
      if (!token) return fail('上传必须提供登录材料凭据', 401);
      const hash = hashClientSessionToken(token);
      const session = await prisma.clientSession.findFirst({ where: {
        revokedAt: null, OR: [{ desktopTokenHash: hash }, { miniProgramTokenHash: hash }],
      }, select: { examId: true } });
      if (!session) return fail('客户端会话令牌无效或已注销', 401);
      if (await isPublicTestExam(session.examId)) return fail('环境测试不保存录像', 403);
      return ok({ discarded: true, reason: 'server_recording' });
    }
    const grant = await prisma.materialUploadGrant.findUnique({ where: { tokenHash: hashUploadTicket(ticket) } });
    if (!grant || grant.consumedAt || grant.expiresAt <= new Date()) return fail('材料上传凭据已失效', 401);
    const pair = await prisma.pairingSession.findUnique({ where: { id: grant.pairingId } });
    if (!pair || pair.claimedAt || pair.expiresAt <= new Date() || pair.purpose !== 'INITIAL') return fail('电脑配对已失效', 401);
    if (await isPublicTestExam(grant.examId)) return fail('环境测试不上传或保存登录材料', 403);

    release = await acquireMaterialUploadSlot(request.signal);
    if (request.signal.aborted) throw new UploadSecurityError('上传已取消，请重试', 408);
    await consumeRateLimit(`upload-material:${grant.pairingId}:${grant.candidateId}`, 8);
    await consumeRateLimit('uploads:materials:global', 1200);
    const settings = await getStorageSettings();
    upload = await readMaterialUpload(request, settings.provider === 'S3');
    const { fields, file } = upload;
    const meta = materialFields.parse(Object.fromEntries(fields));
    if (fields.has('sessionId')) return fail('上传凭据或通道与会话不匹配', 403);
    if (meta.examId !== grant.examId || (meta.candidateId && meta.candidateId !== grant.candidateId)) return fail('材料与考试或考生不匹配', 403);
    if (!await activeGrant(grant)) return fail('材料上传凭据或电脑配对已失效，请重新提交', 401);

    const image = meta.channel === 'IDENTITY_PHOTO';
    if (!file.size) return fail('上传文件为空', 400);
    if (file.size > (image ? 10 : 80) * MB) return fail('上传文件过大', 413);
    if (file.type && !file.type.startsWith(image ? 'image/' : 'video/')) return fail('上传文件类型不符合通道要求', 400);

    const identity = { ...meta, sessionId: grant.id };
    const photo = image ? await validateMedia(await readFile(/* turbopackIgnore: true */ file.filename), meta.channel, file.type, { signal: request.signal }) : null;
    const { id, digest } = photo ? mediaUploadIdentity({ ...identity, buffer: photo.buffer }) : mediaUploadIdentity({ ...identity, digest: file.digest });
    const byteSize = photo?.buffer.length ?? file.size;
    const basename = `${id}-${digest.slice(0, 32)}`;
    const existing = await prisma.mediaSegment.findUnique({ where: { id } });
    if (existing?.deletedAt) return ok({ discarded: true, reason: 'deleted' });
    if (existing?.validatedAt) {
      if (existing.byteSize !== byteSize || !existing.objectPath.split('/').at(-1)?.startsWith(`${basename}.`)) return fail('同一上传标识对应了不同内容', 409);
      return ok({ segment: existing, stored: { objectPath: existing.objectPath, url: existing.objectPath }, duplicate: true });
    }
    const validated = photo || await validateVideoFile(file.filename, file.prefix, meta.channel, request.signal);
    const exam = await prisma.exam.findUnique({ where: { id: grant.examId }, select: { endAt: true } });
    if (!exam || exam.endAt <= new Date()) return fail('考试已结束，不能继续上传材料', 400);
    if (request.signal.aborted) throw new UploadSecurityError('上传已取消，请重试', 408);
    await reserveUploadBytes(`materials:${grant.pairingId}:${grant.candidateId}`, byteSize, 100 * MB, `${id}:${digest}`);
    const objectOptions = {
      filename: `${basename}${validated.extension}`, stableName: true, immutable: true,
      contentType: validated.contentType, prefix: `${grant.examId}/${grant.candidateId}`,
    };
    const stored = photo ? await storeBuffer(photo.buffer, objectOptions, settings) : await storeFile(file, objectOptions, settings);
    const storage = deletionStorage(settings);
    const segment = await withMediaSegmentWrite(async tx => {
      // Grant consumption and competing uploads must see the same committed files.
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${grant.examId} FOR UPDATE`;
      if (!await activeGrant(grant, tx)) {
        if (!await mediaHasReferences(tx, stored.objectPath)) await queueFileDeletion(tx, {
          kind: 'MEDIA', examId: grant.examId, objectPath: stored.objectPath,
          storage, requestedById: 'client-material-upload',
        }, true);
        return null;
      }
      return tx.mediaSegment.upsert({ where: { id }, update: {}, create: {
        id, examId: grant.examId, candidateId: grant.candidateId, uploadGrantId: grant.id, channel: meta.channel,
        byteSize, validatedAt: new Date(), durationSeconds: validated.duration, objectPath: stored.objectPath,
      } });
    }).catch(async error => {
      // Keep immutable retry keys available until the grant expires. The
      // deletion worker rechecks ownership in case the commit did succeed.
      await queueFileDeletion(prisma, { kind: 'ORPHAN_MEDIA', examId: grant.examId, objectPath: stored.objectPath, storage,
        requestedById: 'client-material-upload', notBefore: new Date(+grant.expiresAt + 60_000) }, true)
        .catch(() => console.error('Could not queue unbound login material for cleanup'));
      throw error;
    });
    if (!segment) return fail('上传凭据已失效，请重新提交', 401);
    if (segment.objectPath !== stored.objectPath) {
      await deleteStoredObject(stored.objectPath, settings);
      return fail('同一上传标识对应了不同内容', 409);
    }
    return ok({ segment, stored }, { status: 201 });
  } catch (error) {
    if (error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof z.ZodError) return fail('上传参数格式不正确', 400);
    if (request.signal.aborted) return fail('上传已取消，请重试', 408);
    return fail(toErrorMessage(error), 500);
  } finally {
    try { await upload?.dispose(); }
    catch (error) { console.error('Failed to remove staged material upload', error); }
    finally { release?.(); }
  }
}

export const OPTIONS = options;
