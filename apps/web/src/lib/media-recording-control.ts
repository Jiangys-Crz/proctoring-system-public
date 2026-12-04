import { z } from 'zod';
import { mediaApiToken } from './media-api-auth';
import { mediaStreamPath, type LiveChannel } from './media-read-token';
import { createRequestAdmission, RequestAdmissionError } from './request-admission';

const pathPattern = /^live\/([A-Za-z0-9_-]{1,128})_(DESKTOP_SCREEN|DESKTOP_CAMERA|MOBILE_CAMERA)$/;
const modePattern = /^[01]{3}$/;
const recordPathPrefix = '/live-recordings/%path/';
const recordFileTemplate = '/%Y-%m-%d_%H-%M-%S-%f';
const pathPageSize = 250;
const maxPages = 40;
const pathConfig = z.object({ name: z.string(), record: z.boolean(), recordPath: z.string(), recordSegmentDuration: z.string().optional() });
const livePath = z.object({ name: z.string(), ready: z.boolean() });
const publisherPath = livePath.extend({
  online: z.boolean().optional(), onlineTime: z.string().nullable().optional(), readyTime: z.string().nullable().optional(),
});
const mediaSuccess = z.object({ status: z.literal('ok') });
const mediaError = z.object({ status: z.literal('error'), error: z.string().min(1) });
const pageShape = z.object({
  items: z.array(z.unknown()).max(pathPageSize).nullable(),
  pageCount: z.number().int().min(0).max(maxPages),
});

type Bit = '0' | '1';
export type LiveRecordingMode = `${Bit}${Bit}${Bit}`;

type RecordingConfig = { record: boolean; recordPath: string; recordSegmentDuration?: string };

export type LiveRecordingPath = {
  sessionId: string;
  channel: LiveChannel;
  ready: boolean;
  configured: boolean;
  mode: LiveRecordingMode | null;
};

function recordingMode(config: RecordingConfig): LiveRecordingMode | null {
  if (!config.record) return '000';
  if (!config.recordPath.startsWith(recordPathPrefix) || !config.recordPath.endsWith(recordFileTemplate)) return null;
  const mode = config.recordPath.slice(recordPathPrefix.length, -recordFileTemplate.length);
  return modePattern.test(mode) && mode !== '000' ? mode as LiveRecordingMode : null;
}

function examPath(name: string) {
  const match = pathPattern.exec(name);
  if (!match || match[1].startsWith('test_')) return null;
  return { sessionId: match[1], channel: match[2] as LiveChannel };
}

function exactPath(sessionId: string, channel: LiveChannel) {
  const name = mediaStreamPath(sessionId, channel).slice(1);
  if (!examPath(name)) throw new Error('直播录像路径无效');
  return name;
}

export function createMediaRecordingControl(options: { fetch: typeof fetch; base: () => string; token: () => string }) {
  // MediaMTX serializes exact-path configuration mutations. Start the HTTP
  // deadline once admitted so a simultaneous three-stream launch can drain.
  // Phone browsers give a WHIP offer 10s; desktop publishers allow 20s.
  // Reserve independent slots so two desktop channels per candidate cannot
  // occupy the entire queue ahead of every phone during a cold start.
  const acquireMobileWrite = createRequestAdmission(16, 600, 30_000);
  const acquireDesktopWrite = createRequestAdmission(16, 600, 30_000);
  const writes = new Map<string, { mode: LiveRecordingMode | 'remove'; work: Promise<void>; signal?: AbortSignal }>();
  let pendingChanges = 0;
  // Presence is only a request-order hint. A restarted gateway, another Web
  // worker or an administrator can change the actual configuration at any time.
  const knownPaths = new Set<string>();
  function rememberPath(name: string) {
    if (knownPaths.size >= 2400 && !knownPaths.has(name)) knownPaths.delete(knownPaths.values().next().value!);
    knownPaths.add(name);
  }

  function configure(name: string, channel: LiveChannel, mode: LiveRecordingMode | 'remove', update: () => Promise<void>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const previous = writes.get(name);
    if (previous?.mode === mode && !previous.signal && !signal) return previous.work;
    // Count jobs waiting behind the same path as well as admitted API work.
    // Each has its own deadline and an aborted predecessor can be retried.
    if (pendingChanges >= 632) throw new RequestAdmissionError();
    pendingChanges++;
    const deadline = Date.now() + 30_000;
    const work = (async () => {
      if (previous) {
        const applied = await previous.work.then(() => true, () => false);
        signal?.throwIfAborted();
        if (applied && previous.mode === mode) return;
      }
      const release = await (channel === 'MOBILE_CAMERA' ? acquireMobileWrite : acquireDesktopWrite)(signal, deadline);
      try { signal?.throwIfAborted(); await update(); } finally { release(); }
    })().finally(() => {
      pendingChanges--;
      if (writes.get(name)?.work === work) writes.delete(name);
    });
    writes.set(name, { mode, work, signal });
    if (!signal) return work;
    // Release the caller immediately on disconnect, while preserving write
    // ordering for any mutation the media server has already received.
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  function mediaRequest(callerSignal?: AbortSignal) {
    const base = new URL(options.base());
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
      throw new Error('媒体管理地址无效');
    }
    const token = options.token();
    const timeout = AbortSignal.timeout(5000);
    const readSignal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    return (path: string, method = 'GET', body?: RecordingConfig) => {
      callerSignal?.throwIfAborted();
      return options.fetch(base.origin + '/v3/' + path, {
        method, signal: method === 'GET' ? readSignal : timeout, redirect: 'error', cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    };
  }

  async function checkedStatus(response: Response, accepted: readonly number[] = []) {
    if (response.ok) {
      mediaSuccess.parse(await response.json());
      return response.status;
    }
    await response.body?.cancel();
    if (accepted.includes(response.status)) return response.status;
    throw new Error(`媒体服务无法更新直播录像配置（HTTP ${response.status}）`);
  }

  async function getLiveRecordingPublisher(sessionId: string, channel: LiveChannel, signal?: AbortSignal): Promise<{ ready: boolean; since?: string | null }> {
    const name = exactPath(sessionId, channel);
    const response = await mediaRequest(signal)(`paths/get/${name}`);
    if (response.status === 404) {
      // A proxy's generic 404 is not proof that a recording has closed.
      mediaError.parse(await response.json());
      return { ready: false };
    }
    if (!response.ok) await checkedStatus(response);
    const item = publisherPath.parse(await response.json());
    if (item.name !== name) throw new Error('媒体服务返回的直播路径无效');
    return { ready: item.online || item.ready, since: item.online ? item.onlineTime : item.readyTime };
  }

  async function updateRecording(name: string, sessionId: string, channel: LiveChannel, mode: LiveRecordingMode, signal?: AbortSignal) {
    const wanted = { record: mode !== '000', recordPath: recordPathPrefix + mode + recordFileTemplate,
      recordSegmentDuration: mode === '100' ? '1m0s' : '10s' };
    const request = mediaRequest(signal);
    const add = async () => {
      const status = await checkedStatus(await request(`config/paths/add/${name}`, 'POST', wanted), [400]);
      if (status !== 400) rememberPath(name);
      return status !== 400;
    };

    // An atomic add covers the common first publication in one request. It
    // cannot replace a path created by another worker or a running recorder.
    if (wanted.record && !knownPaths.has(name) && await add()) return;

    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await request(`config/paths/get/${name}`);
      if (existing.ok) {
        const config = pathConfig.parse(await existing.json());
        if (config.name !== name) throw new Error('媒体服务返回的直播录像配置路径无效');
        rememberPath(name);
        if (recordingMode(config) === mode) {
          const duration = config.recordSegmentDuration ?? '10s';
          if (mode === '000' || duration === wanted.recordSegmentDuration || (mode === '100' && duration === '60s')) return;
          // Avoid restarting an active recorder just to upgrade its rollover
          // interval, including when the initial add raced another worker.
          if ((await getLiveRecordingPublisher(sessionId, channel, signal)).ready) return;
        }
        const status = await checkedStatus(await request(`config/paths/patch/${name}`, 'PATCH', wanted), [404]);
        if (status !== 404) return;
      } else {
        if (!wanted.record && existing.status === 404) {
          // A reverse proxy returning a generic 404 cannot confirm that the
          // gateway is using its record:false default for this path.
          mediaError.parse(await existing.json());
        } else await checkedStatus(existing, [404]);
      }
      knownPaths.delete(name);
      // Missing exact paths already inherit record:false.
      if (!wanted.record || await add()) return;
    }
    throw new Error('直播录像配置正在变更，请稍后重试');
  }

  return {
    getLiveRecordingPublisher,
    hasLiveRecordingPath(sessionId: string, channel: LiveChannel) {
      const name = exactPath(sessionId, channel);
      return knownPaths.has(name) || writes.has(name);
    },
    async setLiveRecording(sessionId: string, channel: LiveChannel, mode: LiveRecordingMode, signal?: AbortSignal) {
      const name = exactPath(sessionId, channel);
      if (!modePattern.test(mode)) throw new Error('直播录像模式无效');
      return configure(name, channel, mode, () => updateRecording(name, sessionId, channel, mode, signal), signal);
    },

    async removeLiveRecordingPath(sessionId: string, channel: LiveChannel) {
      const name = exactPath(sessionId, channel);
      return configure(name, channel, 'remove', async () => {
        await checkedStatus(await mediaRequest()(`config/paths/delete/${name}`, 'DELETE'), [404]);
        knownPaths.delete(name);
      });
    },

    async listLiveRecordingPaths(): Promise<LiveRecordingPath[]> {
      const rows = new Map<string, LiveRecordingPath>();
      const request = mediaRequest();
      function getPath(name: string) {
        const existing = rows.get(name);
        if (existing) return existing;
        const parsed = examPath(name);
        if (!parsed) return null;
        const row: LiveRecordingPath = { ...parsed, ready: false, configured: false, mode: '000' };
        rows.set(name, row);
        return row;
      }
      async function list(endpoint: string, accept: (item: unknown) => void) {
        for (let page = 0; page < maxPages; page++) {
          const response = await request(`${endpoint}?itemsPerPage=${pathPageSize}&page=${page}`);
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`媒体服务无法读取直播录像路径（HTTP ${response.status}）`);
          }
          const result = pageShape.parse(await response.json());
          for (const item of result.items ?? []) accept(item);
          if (page + 1 >= result.pageCount) return;
        }
      }
      await Promise.all([
        list('paths/list', item => {
          const live = livePath.parse(item);
          const row = getPath(live.name);
          if (row) row.ready = live.ready;
        }),
        list('config/paths/list', item => {
          const config = pathConfig.parse(item);
          const row = getPath(config.name);
          if (row) {
            rememberPath(config.name);
            row.configured = true;
            row.mode = recordingMode(config);
          }
        }),
      ]);
      return [...rows.values()];
    },
  };
}

const shared = globalThis as typeof globalThis & { mediaRecordingControl?: ReturnType<typeof createMediaRecordingControl> };
export const { hasLiveRecordingPath, setLiveRecording, removeLiveRecordingPath, listLiveRecordingPaths, getLiveRecordingPublisher } = shared.mediaRecordingControl ??= createMediaRecordingControl({
  fetch: (...args) => fetch(...args),
  base: () => process.env.MEDIA_API_INTERNAL_BASE || 'http://127.0.0.1:9997',
  token: mediaApiToken,
});
