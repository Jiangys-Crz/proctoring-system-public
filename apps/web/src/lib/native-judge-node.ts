import { createHash } from 'node:crypto';
import { type NativeJudgeNode } from './native-judge-settings';

export type NativeJudgeHealth = {
  state: 'unknown' | 'ready' | 'unavailable';
  checkedAt?: string;
  message?: string;
};

type Probe = { expiresAt: number; health: NativeJudgeHealth; pending?: Promise<NativeJudgeHealth> };
const probes = new Map<string, Probe>();
const healthKey = (node: NativeJudgeNode) => createHash('sha256').update(JSON.stringify([node.baseUrl, node.secret])).digest('hex');

export function nativeJudgeNodeUrl(node: NativeJudgeNode, route: 'health' | 'judge') {
  return `${node.baseUrl}/${route}`;
}

export function nativeJudgeNodeHeaders(node: NativeJudgeNode): Record<string, string> {
  return node.secret ? { authorization: `Bearer ${node.secret}` } : {};
}

export async function boundedJudgeJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('判题节点响应为空');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error('判题节点响应超过大小限制');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function cachedNativeJudgeHealth(node: NativeJudgeNode): NativeJudgeHealth {
  return probes.get(healthKey(node))?.health || { state: 'unknown' };
}

function setHealth(node: NativeJudgeNode, health: NativeJudgeHealth, expiresAt: number) {
  if (probes.size >= 256) for (const [key, entry] of probes) {
    if (!entry.pending && entry.expiresAt <= Date.now()) probes.delete(key);
  }
  probes.set(healthKey(node), { health, expiresAt });
}

export function noteNativeJudgeFailure(node: NativeJudgeNode, status?: number) {
  const message = status === 401 || status === 403 ? '判题节点拒绝令牌' : status ? `判题节点暂不可用（HTTP ${status}）` : '无法连接判题节点';
  setHealth(node, { state: 'unavailable', message, checkedAt: new Date().toISOString() }, Date.now() + 15_000);
}

export function probeNativeJudgeNode(node: NativeJudgeNode, force = false): Promise<NativeJudgeHealth> {
  const key = healthKey(node);
  const prior = probes.get(key);
  if (prior?.pending) return prior.pending;
  if (!force && prior && prior.expiresAt > Date.now()) return Promise.resolve(prior.health);
  const entry: Probe = { health: prior?.health || { state: 'unknown' }, expiresAt: 0 };
  entry.pending = (async () => {
    const ready = { state: 'ready', checkedAt: new Date().toISOString() } as const;
    let health: NativeJudgeHealth;
    try {
      const response = await fetch(nativeJudgeNodeUrl(node, 'health'), {
        headers: nativeJudgeNodeHeaders(node), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(2_500),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const message = [401, 403].includes(response.status) ? '判题节点拒绝令牌' : `节点健康检查失败（HTTP ${response.status}）`;
        health = { state: 'unavailable', checkedAt: ready.checkedAt, message };
      } else {
        const body = await boundedJudgeJson(response, 1024) as { ready?: unknown } | null;
        health = body?.ready === true ? ready : { state: 'unavailable', checkedAt: ready.checkedAt, message: '节点尚未就绪' };
      }
    } catch {
      health = { state: 'unavailable', checkedAt: ready.checkedAt, message: '无法连接判题节点' };
    }
    if (probes.get(key) === entry) setHealth(node, health, Date.now() + (health.state === 'ready' ? 5000 : 15_000));
    return health;
  })();
  probes.set(key, entry);
  return entry.pending;
}

export function nativeJudgeNodeStatus({ secret, ...node }: NativeJudgeNode) {
  return { ...node, secretConfigured: Boolean(secret), health: cachedNativeJudgeHealth({ ...node, secret }) };
}
