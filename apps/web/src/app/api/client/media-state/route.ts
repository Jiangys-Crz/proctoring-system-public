import { prisma } from '@/lib/db';
import { clientSessionTokenFromRequest, verifyClientTokenValueForSession } from '@/lib/client-auth';
import { readClientMediaSession } from '@/lib/client-media-session';
import { publicObjectUrl } from '@/lib/storage';
import { isSharedLiveFramePath } from '@/lib/live-frame-path';
import { options, fail, ok, toErrorMessage } from '@/lib/http';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get('sessionId');
    const summaryOnly = searchParams.get('summaryOnly') === 'true';
    if (!sessionId) return fail('缺少 sessionId', 400);

    const token = clientSessionTokenFromRequest(request);
    if (!token) return fail('客户端会话令牌无效或已过期', 401);
    const session = await readClientMediaSession(sessionId, searchParams.get('recoveryPairCode'));
    if (!session) return fail('未找到有效客户端会话', 404);
    if (!verifyClientTokenValueForSession(token, session, 'DESKTOP')) return fail('客户端会话令牌无效或已过期', 401);

    const [segments, frames] = await Promise.all([
      summaryOnly ? Promise.resolve([]) : prisma.mediaSegment.findMany({
        where: { sessionId: session.id, deletedAt: null, channel: { in: ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'] } },
        orderBy: { startedAt: 'desc' }, take: 12,
      }),
      summaryOnly || session.status === 'FINISHED' ? Promise.resolve([]) : prisma.liveFrame.findMany({
        where: { sessionId: session.id, channel: { in: ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'] } },
        orderBy: { capturedAt: 'desc' }, take: 3,
      }),
    ]);

    const latest: Record<string, unknown> = {};
    const live: Record<string, unknown> = {};
    const urls: Promise<void>[] = [];
    for (const segment of segments) {
      if (latest[segment.channel]) continue;
      latest[segment.channel] = segment;
      urls.push(publicObjectUrl(segment.objectPath).then(url => {
        latest[segment.channel] = { ...segment, objectPath: url || segment.objectPath };
      }));
    }
    for (const frame of frames) {
      if (live[frame.channel] || isSharedLiveFramePath(frame.objectPath)) continue;
      live[frame.channel] = frame;
      urls.push(publicObjectUrl(frame.objectPath).then(url => {
        live[frame.channel] = { ...frame, objectPath: url || frame.objectPath };
      }));
    }
    await Promise.all(urls);

    return ok({
      serverNow: new Date().toISOString(),
      session: {
        id: session.id,
        status: session.status,
        lastDesktopSeenAt: session.lastDesktopSeenAt,
        lastMiniProgramSeenAt: session.lastMiniProgramSeenAt,
        miniProgramOfflineAt: session.miniProgramOfflineAt,
        requireSecondCamera: session.requireSecondCamera
      },
      recoveryPair: session.recoveryPair,
      latest,
      live
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
