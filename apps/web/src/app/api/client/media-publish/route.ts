import { verifyClientTokenForSession } from '@/lib/client-auth';
import { createMediaPublishToken } from '@/lib/media-publish-token';
import { canPublishClientMedia, readClientMediaSession } from '@/lib/client-media-session';
import { liveChannels, mediaStreamPath, type LiveChannel } from '@/lib/media-read-token';
import { fail, ok, toErrorMessage } from '@/lib/http';
import { prepareLiveRecording, RecordingNotReadyError } from '@/lib/live-recording-worker';
import { isRequestAdmissionError } from '@/lib/request-admission';

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const sessionId = params.get('sessionId') || '', channel = params.get('channel') || '';
    if (!liveChannels.includes(channel as LiveChannel) || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return fail('推流参数不正确', 400);
    const session = await readClientMediaSession(sessionId);
    if (!session || !verifyClientTokenForSession(request, session, channel === 'MOBILE_CAMERA' ? 'MINIPROGRAM' : 'DESKTOP')) return fail('客户端会话令牌无效或已注销', 401);
    if (!canPublishClientMedia(session, channel)) return fail('当前会话不允许该画面推流', 403);
    const base = process.env.MEDIA_RTMPS_PUBLIC_BASE;
    if (!base) return fail('管理员尚未配置加密媒体服务地址', 503);
    const url = new URL(base);
    if (url.protocol !== 'rtmps:' || url.username || url.password || url.search || url.hash || url.pathname !== '') {
      // URL normalizes an empty hierarchical path to '/', depending on the scheme.
      if (url.protocol !== 'rtmps:' || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return fail('加密媒体服务地址配置不正确', 503);
    }
    await prepareLiveRecording(sessionId, session.examId, channel as LiveChannel, session, request.signal);
    request.signal.throwIfAborted();
    const credential = createMediaPublishToken(session, channel as LiveChannel);
    url.pathname = mediaStreamPath(sessionId, channel);
    url.searchParams.set('token', credential.token);
    return ok({ ...credential, url: url.toString() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (isRequestAdmissionError(error) || error instanceof RecordingNotReadyError) return Response.json({
      ok: false, message: error instanceof RecordingNotReadyError ? error.message : '推流建连繁忙，请稍后重试',
    }, {
      status: 503, headers: { 'Retry-After': '2', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
    });
    return fail(toErrorMessage(error), 500);
  }
}
export { clientApiPreflight as OPTIONS } from '@/lib/client-api-cors';
