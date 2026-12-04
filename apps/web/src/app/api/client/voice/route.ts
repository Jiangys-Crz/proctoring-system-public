import { authorizeAuxiliaryUpload, admitAuxiliaryUpload, acquireUploadSlot, boundedUploadForm, UploadSecurityError } from '@/lib/upload-security';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { verifyClientTokenForSession } from '@/lib/client-auth';
import { publicObjectUrl, storeBuffer } from '@/lib/storage';
import { getStorageSettings } from '@/lib/settings';
import { queueFailedMedia } from '@/lib/unpublished-media';
import { SessionWriteQueueError, withSessionWrite } from '@/lib/session-write';
import { options, fail, ok, toErrorMessage } from '@/lib/http';
import { Prisma, type ClientSession } from '@prisma/client';

const QuerySchema = z.object({
  sessionId: z.string().min(1),
  after: z.string().optional()
});

const MAX_VOICE_BYTES = 8 * 1024 * 1024;
type VoicePollSession = Pick<ClientSession, 'id' | 'desktopTokenHash' | 'miniProgramTokenHash' | 'revokedAt'> & {
  hasMessages: number | bigint;
};

async function authorizeVoiceWrite(db: Pick<Prisma.TransactionClient, 'clientSession'>, request: Request, sessionId: string) {
  const session = await db.clientSession.findUnique({ where: { id: sessionId }, select: {
    id: true, examId: true, candidateId: true, desktopTokenHash: true, miniProgramTokenHash: true, revokedAt: true, status: true,
    exam: { select: { startAt: true, endAt: true } },
  } });
  if (!session) throw new UploadSecurityError('客户端会话不存在', 404);
  if (!verifyClientTokenForSession(request, session, 'MINIPROGRAM')) throw new UploadSecurityError('客户端会话令牌无效或已过期', 401);
  const now = new Date();
  if (session.status === 'FINISHED') throw new UploadSecurityError('客户端会话已经结束', 409);
  if (now < session.exam.startAt || now > session.exam.endAt) throw new UploadSecurityError('当前不在考试时间内，不能发送语音消息', 400);
  return session;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const query = QuerySchema.parse({
      sessionId: searchParams.get('sessionId'),
      after: searchParams.get('after') || undefined
    });
    const after = query.after ? new Date(query.after) : null;
    const invalidAfter = after !== null && !Number.isFinite(after.getTime());
    const afterFilter = after && !invalidAfter ? Prisma.sql`AND m.createdAt > ${after}` : Prisma.empty;
    // Phones poll every three seconds. Check the indexed message range with
    // the live session credentials, then load payloads only for an authorized reader.
    const [session] = await prisma.$queryRaw<VoicePollSession[]>`
      SELECT s.id, s.desktopTokenHash, s.miniProgramTokenHash, s.revokedAt,
        EXISTS(SELECT 1 FROM VoiceMessage m WHERE m.sessionId = s.id AND m.sender = 'ADMIN' ${afterFilter}) AS hasMessages
      FROM ClientSession s WHERE s.id = ${query.sessionId}`;
    if (!session) return fail('客户端会话不存在', 404);
    if (!verifyClientTokenForSession(request, session, 'MINIPROGRAM')) return fail('客户端会话令牌无效或已过期', 401);
    if (invalidAfter) return fail('服务暂不可用，请稍后再试', 500);
    if (!session.hasMessages) return ok([]);
    const messages = await prisma.voiceMessage.findMany({
      where: {
        sessionId: session.id,
        sender: 'ADMIN',
        ...(after ? { createdAt: { gt: after } } : {})
      },
      orderBy: { createdAt: 'asc' },
      take: 20
    });
    const safeMessages = await Promise.all(
      messages.map(async (message) => ({
        ...message,
        objectPath: (await publicObjectUrl(message.objectPath)) || message.objectPath
      }))
    );
    return ok(safeMessages);
  } catch (error) {
    if (error instanceof UploadSecurityError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    const authorized = await authorizeAuxiliaryUpload(request);
    const account = await admitAuxiliaryUpload(`session:${authorized.id}`, 20);
    release = acquireUploadSlot();
    const form = await boundedUploadForm(request, 9 * 1024 * 1024);
    const file = form.get('file');
    if (!(file instanceof File)) return fail('缺少语音文件', 400);
    if (file.size > MAX_VOICE_BYTES) return fail('语音文件过大', 413);
    if (file.type && !file.type.startsWith('audio/')) return fail('语音只允许上传音频文件', 400);
    const sessionId = `${form.get('sessionId') || ''}`;
    if (sessionId !== authorized.id) return fail('上传会话不匹配', 403);
    const durationMs = Number(form.get('durationMs') || 0) || undefined;
    if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 2_147_483_647)) return fail('语音时长无效', 400);
    const session = await authorizeVoiceWrite(prisma, request, sessionId);
    const buffer = Buffer.from(await file.arrayBuffer());
    await account(buffer.length);
    const settings = await getStorageSettings();
    const stored = await storeBuffer(buffer, {
      filename: `voice-miniprogram-${Date.now()}-${file.name || 'reply.m4a'}`,
      contentType: file.type || undefined,
      prefix: `${session.examId}/${session.candidateId}/voice`
    }, settings);
    const message = await withSessionWrite(session.id, async tx => {
      const fresh = await authorizeVoiceWrite(tx, request, session.id);
      return tx.voiceMessage.create({ data: { examId: fresh.examId, candidateId: fresh.candidateId, sessionId: fresh.id,
        sender: 'MINIPROGRAM', objectPath: stored.objectPath, durationMs } });
    }, { signal: request.signal }).catch(async error => {
      await queueFailedMedia([stored.objectPath], settings, session.examId, 'voice-upload');
      throw error;
    });
    return ok({ ...message, objectPath: stored.url || message.objectPath }, { status: 201 });
  } catch (error) {
    if (error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof SessionWriteQueueError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  } finally { release?.(); }
}

export const OPTIONS = options;
