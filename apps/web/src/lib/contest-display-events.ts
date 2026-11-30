import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { AuthError } from './auth';
import { authorizeContestDisplay, ContestDisplayAccessLost, getContestDisplayViewer, readContestDisplayConfig, type ContestDisplayViewer } from './contest-display-config';
import { contestDisplayControlState, contestDisplayResponse, contestDisplaySourcesUnchanged, readContestDisplayContent } from './contest-display-data';
import type { ContestDisplayResponse } from './contest-display-contract';
import { coalesceContestRead } from './contest-read-coalescing';
import { createRequestAdmission } from './request-admission';

type Content = Awaited<ReturnType<typeof readContestDisplayContent>>;
type Config = Awaited<ReturnType<typeof readContestDisplayConfig>>;
type CachedRead = { configKey: string; expires: number; promise: Promise<Content> };
type SnapshotFrame = { data: Omit<ContestDisplayResponse, 'serverTime'>; fingerprint: string; json?: string };
const runtime = globalThis as typeof globalThis & {
  contestDisplayRuntime?: {
    events: EventEmitter;
    connections: Map<string, number>;
    reads: Map<string, CachedRead>;
    configReads: Map<string, Promise<Config>>;
    ticks: Map<string, ReturnType<typeof setInterval>>;
    snapshotFrames: WeakMap<Content, Map<string, SnapshotFrame>>;
    sourceChecks: WeakMap<Content, Promise<boolean>>;
    configKeys: WeakMap<Config, string>;
    acquire: ReturnType<typeof createRequestAdmission>;
  };
};
const hub = runtime.contestDisplayRuntime ??= {
  events: new EventEmitter().setMaxListeners(0),
  connections: new Map(),
  reads: new Map(),
  configReads: new Map(),
  ticks: new Map(),
  snapshotFrames: new WeakMap(),
  sourceChecks: new WeakMap(),
  configKeys: new WeakMap(),
  acquire: createRequestAdmission(4, 24, 2500),
};
const { configReads, ticks, snapshotFrames, sourceChecks, configKeys } = hub;

export function notifyContestDisplay(examId: string) {
  hub.reads.delete(examId);
  configReads.delete(examId);
  hub.events.emit(examId);
}

export function sharedContestDisplayConfig(examId: string) {
  return coalesceContestRead(configReads, examId, () => readContestDisplayConfig(examId));
}

export function contestDisplayConfigKey(config: Config) {
  const key = configKeys.get(config) ?? JSON.stringify(config);
  configKeys.set(config, key);
  return key;
}

export function sharedContestDisplayContent(examId: string, config: Config) {
  const configKey = contestDisplayConfigKey(config);
  const current = hub.reads.get(examId);
  if (current?.configKey === configKey && current.expires > Date.now()) return current.promise;
  for (const [id, read] of hub.reads) if (read.expires <= Date.now()) hub.reads.delete(id);
  const entry: CachedRead = {
    configKey, expires: Infinity,
    promise: hub.acquire().then(async release => {
      try { return await readContestDisplayContent(examId, config); }
      finally { release(); }
    }).then(content => {
      const now = Date.now();
      const { beforeStart, endAt, freezeAt, frozen, startAt } = content.data.exam;
      entry.expires = Math.min(now + 1_000,
        beforeStart ? Date.parse(startAt) : Infinity,
        frozen || !freezeAt ? Infinity : Date.parse(freezeAt),
        Date.parse(endAt) > now ? Date.parse(endAt) : Infinity);
      return content;
    }).catch(error => {
      if (hub.reads.get(examId) === entry) hub.reads.delete(examId);
      throw error;
    }),
  };
  if (hub.reads.size < 64 || current) hub.reads.set(examId, entry);
  return entry.promise;
}

export function sharedContestDisplaySourceCheck(examId: string, content: Content) {
  const existing = sourceChecks.get(content);
  if (existing) return existing;
  const verification = contestDisplaySourcesUnchanged(examId, content).finally(() => sourceChecks.delete(content));
  sourceChecks.set(content, verification);
  return verification;
}

export function contestDisplaySnapshotFrame(config: Config, content: Content, viewer: ContestDisplayViewer): SnapshotFrame {
  const views = snapshotFrames.get(content) ?? new Map<string, SnapshotFrame>();
  const key = JSON.stringify([viewer.manage, viewer.key, Date.now() >= Date.parse(content.data.exam.endAt)]);
  const existing = views.get(key);
  if (existing) return existing;
  const { serverTime: _serverTime, ...data } = contestDisplayResponse(config, content, viewer);
  const frame = { data, fingerprint: createHash('sha256').update(JSON.stringify({
    ...data, contest: { ...data.contest, updatedAt: null },
  })).digest('base64url') };
  views.set(key, frame);
  snapshotFrames.set(content, views);
  return frame;
}

export function openContestDisplayStream(request: Request, examId: string) {
  const count = hub.connections.get(examId) ?? 0;
  if (count >= 24 || [...hub.connections.values()].reduce((total, value) => total + value, 0) >= 96) {
    throw new AuthError('XCPC 大屏连接数量已满，请稍后重试', 503);
  }
  hub.connections.set(examId, count + 1);
  if (!ticks.has(examId)) ticks.set(examId, setInterval(() => hub.events.emit(examId), 1_250));
  const encoder = new TextEncoder();
  let dispose = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true, reading = false, dirty = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let lifetime: ReturnType<typeof setTimeout> | undefined;
      let previous = '';
      let announced = '';
      let pendingConfig: string | null = null;
      const close = () => {
        if (!open) return;
        open = false;
        request.signal.removeEventListener('abort', close);
        hub.events.off(examId, refreshForRequest);
        const remaining = (hub.connections.get(examId) ?? 1) - 1;
        if (remaining > 0) hub.connections.set(examId, remaining);
        else {
          hub.connections.delete(examId);
          clearInterval(ticks.get(examId));
          ticks.delete(examId);
        }
        clearInterval(heartbeat);
        clearTimeout(lifetime);
        try { controller.close(); } catch { /* The HTTP consumer already closed. */ }
      };
      const enqueue = (message: string) => {
        if (!open) return;
        if ((controller.desiredSize ?? 0) < 1) { close(); return; }
        try { controller.enqueue(encoder.encode(message)); } catch { close(); }
      };
      function unavailable(error: unknown) {
        const message = error instanceof AuthError ? error.message : 'XCPC 大屏连接暂时中断，正在重新同步';
        if (previous !== message) {
          previous = message;
          enqueue(`event: unavailable\ndata: ${JSON.stringify({ message })}\n\n`);
        }
        if (error instanceof ContestDisplayAccessLost) close();
      }
      async function pushSnapshot(config: Config, key: string) {
        try {
          const content = await sharedContestDisplayContent(examId, config);
          if (!open) return;
          const [latest, viewer, sourcesUnchanged] = await Promise.all([
            sharedContestDisplayConfig(examId), getContestDisplayViewer(request, examId), sharedContestDisplaySourceCheck(examId, content),
          ]);
          authorizeContestDisplay(latest, viewer);
          if (contestDisplayConfigKey(latest) !== key || announced !== key || !open) return;
          if (!sourcesUnchanged) throw new AuthError('XCPC 大屏名单已更新，请重新同步', 409);
          const frame = contestDisplaySnapshotFrame(config, content, viewer);
          if (frame.fingerprint !== previous) {
            previous = frame.fingerprint;
            frame.json ??= JSON.stringify(frame.data).slice(1);
            enqueue(`event: snapshot\ndata: {"serverTime":${Date.now()},${frame.json}\n\n`);
          }
        } catch (error) {
          if (announced === key) unavailable(error);
        } finally {
          if (pendingConfig === key) pendingConfig = null;
        }
      }
      async function refresh() {
        if (!open) return;
        if (reading) { dirty = true; return; }
        reading = true;
        try {
          const [config, viewer] = await Promise.all([sharedContestDisplayConfig(examId), getContestDisplayViewer(request, examId)]);
          authorizeContestDisplay(config, viewer);
          if (!open) return;
          const key = contestDisplayConfigKey(config);
          if (announced !== key) {
            announced = key;
            enqueue(`event: settings\ndata: ${JSON.stringify(contestDisplayControlState(config, viewer.manage))}\n\n`);
          }
          if (pendingConfig !== key) {
            pendingConfig = key;
            void pushSnapshot(config, key);
          }
        } catch (error) {
          unavailable(error);
        } finally {
          reading = false;
          if (open && dirty) {
            dirty = false;
            void refresh();
          }
        }
      }
      // Shared timer and settings notifications run outside this viewer's request context.
      const refreshForRequest = AsyncLocalStorage.bind(refresh);
      dispose = close;
      if (request.signal.aborted) { close(); return; }
      request.signal.addEventListener('abort', close, { once: true });
      hub.events.on(examId, refreshForRequest);
      enqueue('retry: 1500\n\n');
      heartbeat = setInterval(() => enqueue(': keepalive\n\n'), 10_000);
      lifetime = setTimeout(close, 55_000);
      void refresh();
    },
    cancel() { dispose(); },
  }, { highWaterMark: 3 });
}
