import { z } from 'zod';
import { mediaApiToken } from './media-api-auth';
import { mediaStreamPath, type LiveChannel } from './media-read-token';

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
  function mediaRequest() {
    const base = new URL(options.base());
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
      throw new Error('媒体管理地址无效');
    }
    const token = options.token();
    const signal = AbortSignal.timeout(5000);
    return (path: string, method = 'GET', body?: RecordingConfig) => options.fetch(base.origin + '/v3/' + path, {
      method, signal, redirect: 'error', cache: 'no-store',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function checkedStatus(response: Response, accepted: readonly number[] = []) {
    await response.body?.cancel();
    if (response.ok || accepted.includes(response.status)) return response.status;
    throw new Error(`媒体服务无法更新直播录像配置（HTTP ${response.status}）`);
  }

  async function getLiveRecordingPublisher(sessionId: string, channel: LiveChannel): Promise<{ ready: boolean; since?: string | null }> {
    const name = exactPath(sessionId, channel);
    const response = await mediaRequest()(`paths/get/${name}`);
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

  return {
    getLiveRecordingPublisher,

    async setLiveRecording(sessionId: string, channel: LiveChannel, mode: LiveRecordingMode) {
      const name = exactPath(sessionId, channel);
      if (!modePattern.test(mode)) throw new Error('直播录像模式无效');
      const wanted = { record: mode !== '000', recordPath: recordPathPrefix + mode + recordFileTemplate,
        recordSegmentDuration: mode === '100' ? '1m0s' : '10s' };
      const request = mediaRequest();
      const existing = await request(`config/paths/get/${name}`);
      if (existing.ok) {
        const config = pathConfig.parse(await existing.json());
        if (config.name !== name) throw new Error('媒体服务返回的直播录像配置路径无效');
        if (recordingMode(config) === mode) {
          const duration = config.recordSegmentDuration ?? '10s';
          if (mode === '000' || duration === wanted.recordSegmentDuration || (mode === '100' && duration === '60s')) return;
          // MediaMTX 1.21.3 hot-reloads recording fields on the existing stream
          // but restarts the recorder. Avoid a keyframe gap just to upgrade an
          // already-running recorder's rollover interval.
          if ((await getLiveRecordingPublisher(sessionId, channel)).ready) return;
        }
        const status = await checkedStatus(await request(`config/paths/patch/${name}`, 'PATCH', wanted), [404]);
        if (status !== 404) return;
      } else {
        await checkedStatus(existing, [404]);
      }
      // Missing exact paths already inherit record:false. Creating one for an
      // enabled stream preserves the rest of the same gateway path defaults.
      if (!wanted.record) return;
      const status = await checkedStatus(await request(`config/paths/add/${name}`, 'POST', wanted), [400]);
      if (status === 400) {
        // MediaMTX uses 400 if another request already created this config.
        // Keep any unrelated settings, and surface any real write error.
        await checkedStatus(await request(`config/paths/patch/${name}`, 'PATCH', wanted));
      }
    },

    async removeLiveRecordingPath(sessionId: string, channel: LiveChannel) {
      const name = exactPath(sessionId, channel);
      await checkedStatus(await mediaRequest()(`config/paths/delete/${name}`, 'DELETE'), [404]);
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
            row.configured = true;
            row.mode = recordingMode(config);
          }
        }),
      ]);
      return [...rows.values()];
    },
  };
}

export const { setLiveRecording, removeLiveRecordingPath, listLiveRecordingPaths, getLiveRecordingPublisher } = createMediaRecordingControl({
  fetch: (...args) => fetch(...args),
  base: () => process.env.MEDIA_API_INTERNAL_BASE || 'http://127.0.0.1:9997',
  token: mediaApiToken,
});
