import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { mediaApiToken } from './media-api-auth';
import { liveChannels, mediaStreamPath, type LiveChannel } from './media-read-token';
import { voiceStreamPath } from './voice-call-token';

// The path APIs describe already attached readers and sources. WebRTC's
// session list also includes peers still waiting for ICE or the first track.
const protocols = {
  webRTCSession: 'webrtc/sessions',
  hlsSession: 'hls/sessions',
  rtmpConn: 'rtmp/conns',
  rtmpsConn: 'rtmps/conns',
} as const;
type Protocol = keyof typeof protocols;
type Connection = { type: Protocol; id: string };
const connection = z.object({ type: z.string(), id: z.string() });
const sessionRow = z.object({ path: z.string(), id: z.string() });
const pathRow = z.object({
  name: z.string(),
  source: connection.nullish(),
  readers: z.array(connection).nullish(),
});
const pageSize = 250;
const maxPages = 40;
const pageShape = z.object({ items: z.array(z.unknown()).max(pageSize).nullable(), pageCount: z.number().int().min(0).max(maxPages) });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function mediaPage(response: Response) {
  // Keep the shared media node from returning unbounded data to a session
  // mutation. Responses can contain signaling credentials; retain only IDs.
  const body = response.body?.getReader();
  if (!body) throw new Error('媒体服务未返回连接列表');
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await body.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new Error('媒体服务连接列表过大');
      parts.push(value);
    }
  } finally {
    await body.cancel().catch(() => {});
    body.releaseLock();
  }
  return pageShape.parse(JSON.parse(Buffer.concat(parts, bytes).toString('utf8')));
}

type StopRequest = { paths: ReadonlySet<string>; resolve: () => void; reject: (error: unknown) => void };
type StopBatch = { origin: string; token: string; paths: Set<string>; requests: StopRequest[]; timer: ReturnType<typeof setTimeout> };

export function createSessionLiveMediaStopper(options: { fetch: typeof fetch; base: () => string; token: () => string }) {
  let pending: StopBatch | undefined;
  async function closeBatch({ origin, token, paths }: StopBatch) {
    // Only callers enrolled before the scan share it. A later revocation needs
    // a fresh inventory that includes peers attached while this one was running.
    const signal = AbortSignal.timeout(5000);
    const request = (path: string, method = 'GET') => options.fetch(origin + path, {
      method, signal, redirect: 'error', cache: 'no-store', headers: { authorization: `Bearer ${token}` },
    });
    async function list(endpoint: string, accept: (item: unknown) => void, optional = false) {
      for (let page = 0; page < maxPages; page++) {
        const response = await request(`/v3/${endpoint}/list?itemsPerPage=${pageSize}&page=${page}`);
        if (!response.ok) {
          await response.body?.cancel();
          if (page === 0 && optional && response.status === 404) return;
          throw new Error('媒体服务无法列出监控连接');
        }
        const parsed = await mediaPage(response);
        for (const item of parsed.items ?? []) accept(item);
        if (page + 1 >= parsed.pageCount) return;
      }
    }

    const failures = new Map<string, unknown>();
    const targets = new Map<string, Connection & { paths: Set<string> }>();
    function add(path: string, type: string, id: string) {
      if (!Object.hasOwn(protocols, type)) return;
      if (!uuid.test(id)) throw new Error('媒体服务返回无效的监控连接编号');
      const protocol = type as Protocol;
      const key = `${protocol}:${id.toLowerCase()}`;
      const current = targets.get(key);
      if (current) current.paths.add(path);
      else targets.set(key, { type: protocol, id, paths: new Set([path]) });
    }
    function selected(field: 'name' | 'path', accept: (item: unknown, path: string) => void) {
      return (item: unknown) => {
        if (!item || typeof item !== 'object' || !(field in item)) return;
        const path = (item as Record<string, unknown>)[field];
        if (typeof path !== 'string' || !paths.has(path)) return;
        try { accept(item, path); }
        catch (error) { failures.set(path, error); }
      };
    }
    const results = await Promise.allSettled([
      list('paths', selected('name', (item, name) => {
        const path = pathRow.parse(item);
        if (path.source) add(name, path.source.type, path.source.id);
        for (const reader of path.readers ?? []) add(name, reader.type, reader.id);
      })),
      ...Object.entries(protocols).map(([protocol, endpoint]) =>
        list(endpoint, selected('path', (item, path) => add(path, protocol, sessionRow.parse(item).id)), true)),
    ]);
    const connections = [...targets.values()];
    for (let offset = 0; offset < connections.length; offset += 16) {
      await Promise.all(connections.slice(offset, offset + 16).map(async ({ type, id, paths }) => {
        try {
          const response = await request(`/v3/${protocols[type]}/kick/${id}`, 'POST');
          await response.body?.cancel();
          if (!response.ok && response.status !== 404) throw new Error('媒体服务拒绝断开监控连接');
        } catch (error) {
          for (const path of paths) failures.set(path, error);
        }
      }));
    }
    const incompleteInventory = results.find(result => result.status === 'rejected');
    if (incompleteInventory) throw incompleteInventory.reason;
    return failures;
  }

  function flush(batch: StopBatch) {
    if (pending === batch) pending = undefined;
    clearTimeout(batch.timer);
    void closeBatch(batch).then(failures => {
      for (const request of batch.requests) {
        const failedPath = [...request.paths].find(path => failures.has(path));
        if (failedPath) request.reject(failures.get(failedPath));
        else request.resolve();
      }
    }, error => { for (const request of batch.requests) request.reject(error); });
  }

  return async function stop(paths: ReadonlySet<string>) {
    if (!paths.size) return;
    const base = new URL(options.base());
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
      throw new Error('媒体管理地址无效');
    }
    const token = options.token();
    if (pending && (pending.origin !== base.origin || pending.token !== token ||
      pending.requests.length >= 64 || pending.paths.size + paths.size > 600)) flush(pending);
    return new Promise<void>((resolve, reject) => {
      if (!pending) {
        const batch: StopBatch = {
          origin: base.origin, token, paths: new Set(), requests: [],
          timer: setTimeout(() => flush(batch), 10),
        };
        pending = batch;
      }
      pending.requests.push({ paths: new Set(paths), resolve, reject });
      for (const path of paths) pending.paths.add(path);
    });
  };
}

const runtime = globalThis as typeof globalThis & { stopSessionMediaStreams?: ReturnType<typeof createSessionLiveMediaStopper> };
const stopStreams = runtime.stopSessionMediaStreams ??= createSessionLiveMediaStopper({
  fetch: (...args) => fetch(...args),
  base: () => process.env.MEDIA_API_INTERNAL_BASE || 'http://127.0.0.1:9997',
  token: mediaApiToken,
});

/** Stop only the exact session's camera/screen streams; do not touch voice,
 * relays, or another user's stream, even if it has a similar path. */
export async function stopSessionLiveMedia(sessionIds: readonly string[], channels: readonly LiveChannel[] = liveChannels,
  db: Pick<Prisma.TransactionClient, 'liveWebRtcConnection' | 'contestLiveConnection'> = prisma) {
  const ids = [...new Set(sessionIds)];
  const paths = new Set(ids.flatMap(id => channels.map(channel => mediaStreamPath(id, channel).slice(1))));
  if (!paths.size) return;
  await stopStreams(paths);
  const where = { sessionId: { in: ids }, channel: { in: [...channels] } };
  await Promise.all([
    db.liveWebRtcConnection.deleteMany({ where }),
    db.contestLiveConnection.deleteMany({ where }),
  ]);
}

/** Reuse the exact path scanner for both sides of a deleted exam's voice call. */
export function stopVoiceCallLiveMedia(callIds: readonly string[]) {
  const paths = new Set(callIds.flatMap(id => (['ADMIN', 'DESKTOP'] as const)
    .map(side => voiceStreamPath(id, side, 'publish').slice(1))));
  return stopStreams(paths);
}
