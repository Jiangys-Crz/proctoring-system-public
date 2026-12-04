import { AuthError, requireSessionSubject } from '@/lib/auth';
import { fail, options, toErrorMessage } from '@/lib/http';
import { authorizeMediaRead } from '@/lib/media-read-access';
import { createMediaReadToken, liveChannels, mediaStreamPath, type LiveChannel } from '@/lib/media-read-token';
import { browserIceAnswer } from '@/lib/browser-ice';
import { readContestLiveBody } from '@/lib/contest-live-body';
import { deleteLiveWebRtcResource, liveWebRtcResource, liveWebRtcResourceProof, verifyLiveWebRtcResourceProof } from '@/lib/live-webrtc';

import { acquireMediaReadOffer } from '@/lib/media-signaling-admission';
import { isRequestAdmissionError } from '@/lib/request-admission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function mediaBase() {
  return (process.env.MEDIA_WHIP_INTERNAL_BASE || 'http://127.0.0.1:8889').replace(/\/+$/, '');
}

function requestParams(request: Request) {
  const url = new URL(request.url);
  return {
    sessionId: url.searchParams.get('sessionId') || '',
    channel: url.searchParams.get('channel') || '',
    resource: url.searchParams.get('resource') || '',
    proof: url.searchParams.get('proof') || ''
  };
}

function readPath(sessionId: string, channel: string) {
  return `${mediaStreamPath(sessionId, channel)}/whep`;
}

function safeResourcePath(value: string, sessionId: string, channel: string) {
  if (!value) return '';
  try {
    const id = liveWebRtcResource(value, mediaBase(), mediaStreamPath(sessionId, channel));
    return `${readPath(sessionId, channel)}/${id}`;
  } catch {
    return '';
  }
}

async function authorizeResource(request: Request) {
  const { sessionId, channel, resource, proof } = requestParams(request);
  const viewerId = await requireSessionSubject(request);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !liveChannels.includes(channel as LiveChannel)) {
    throw new AuthError('直播参数不正确', 400);
  }
  const path = safeResourcePath(resource, sessionId, channel);
  if (!path) throw new AuthError('WHEP 资源地址无效或已过期', 400);
  if (!verifyLiveWebRtcResourceProof(proof, path, viewerId)) throw new AuthError('无权操作该观看连接', 403);
  return { sessionId, channel: channel as LiveChannel, path, viewerId };
}

function responseHeaders(upstream: Response) {
  const headers = new Headers();
  headers.set('cache-control', 'private, no-store');
  headers.set('content-type', upstream.headers.get('content-type') || 'application/sdp');
  const etag = upstream.headers.get('etag');
  if (etag) headers.set('etag', etag);
  return headers;
}

export async function POST(request: Request) {
  let created: { id: string; sessionId: string; channel: string } | undefined;
  let release: (() => void) | undefined;
  try {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('application/sdp')) return fail('WHEP 请求体必须是 application/sdp', 415);
    const offer = (await readContestLiveBody(request, 65536)).toString('utf8');
    if (!offer.trim().startsWith('v=0')) return fail('WHEP SDP offer 无效', 400);
    release = await acquireMediaReadOffer(request.signal);
    const { sessionId, channel } = requestParams(request);
    const viewerId = await requireSessionSubject(request);
    await authorizeMediaRead({ id: viewerId }, sessionId, channel);
    const token = createMediaReadToken(viewerId, sessionId, channel as LiveChannel);

    const upstream = await fetch(`${mediaBase()}${readPath(sessionId, channel)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp', accept: 'application/sdp', authorization: `Bearer ${token}` },
      body: offer,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
    });
    const headers = responseHeaders(upstream);
    const location = upstream.headers.get('location');
    if (upstream.ok && location) {
      const resource = safeResourcePath(location, sessionId, channel);
      if (resource) {
        created = { id: resource.split('/').at(-1)!, sessionId, channel };
        if (await requireSessionSubject(request) !== viewerId) throw new AuthError('无权操作该观看连接', 403);
        await authorizeMediaRead({ id: viewerId }, sessionId, channel);
        const local = new URL(request.url);
        local.searchParams.set('resource', resource);
        local.searchParams.set('proof', liveWebRtcResourceProof(resource, viewerId));
        headers.set('location', `${local.pathname}${local.search}`);
      }
    }
    const body = await upstream.text();
    if (request.signal.aborted) throw new AuthError('观看请求已取消', 408);
    return new Response(upstream.ok ? browserIceAnswer(body) : body, { status: upstream.status, headers });
  } catch (error) {
    if (created) {
      await deleteLiveWebRtcResource(created.id, created.sessionId, created.channel).catch(cleanupError => {
        console.error('Failed to close unissued WHEP reader', cleanupError);
      });
    }
    if (isRequestAdmissionError(error)) {
      return Response.json({ ok: false, message: '直播建连繁忙，请稍后重试' }, {
        status: 503, headers: { 'Retry-After': '2', 'Cache-Control': 'no-store' }
      });
    }
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 502);
  } finally { release?.(); }
}

export async function DELETE(request: Request) {
  try {
    const { sessionId, channel, path, viewerId } = await authorizeResource(request);
    await authorizeMediaRead({ id: viewerId }, sessionId, channel, false);
    const token = createMediaReadToken(viewerId, sessionId, channel);
    const upstream = await fetch(`${mediaBase()}${path}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}`, ...(request.headers.get('if-match') ? { 'if-match': request.headers.get('if-match')! } : {}) },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000)
    });
    return new Response(upstream.status === 204 ? null : await upstream.text(), { status: upstream.status, headers: responseHeaders(upstream) });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 502);
  }
}

export async function PATCH(request: Request) {
  try {
    const { sessionId, channel, path, viewerId } = await authorizeResource(request);
    if (!request.headers.get('content-type')?.startsWith('application/trickle-ice-sdpfrag')) return fail('候选地址格式不正确', 415);
    const body = (await readContestLiveBody(request, 65536)).toString('utf8');
    // PATCH reaches an already-open peer. The media server doesn't negotiate
    // playback authorization again, so recheck after awaiting the request body.
    if (await requireSessionSubject(request) !== viewerId) throw new AuthError('无权操作该观看连接', 403);
    await authorizeMediaRead({ id: viewerId }, sessionId, channel);
    const token = createMediaReadToken(viewerId, sessionId, channel);
    const upstream = await fetch(`${mediaBase()}${path}`, {
      method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/trickle-ice-sdpfrag', 'if-match': '*' },
      body, cache: 'no-store', redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    });
    return new Response(upstream.status === 204 ? null : await upstream.text(), { status: upstream.status, headers: responseHeaders(upstream) });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 502);
  }
}

export const OPTIONS = options;
