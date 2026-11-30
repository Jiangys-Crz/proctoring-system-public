import { createHash } from 'node:crypto';
import { NATIVE_SUBMISSION_LANGUAGES } from '@cwnupaa/proctor-shared';
import { type NativeJudgeNode } from './native-judge-settings';
import { DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, MAX_NATIVE_JUDGE_NODE_CONCURRENCY } from './native-judge-limits';

export type NativeJudgeHealth = {
  state: 'unknown' | 'ready' | 'unavailable';
  checkedAt?: string;
  message?: string;
  revisionCache?: true;
  testlibComparatorsOnly?: true;
  answerFileUpload?: true;
  submissionLanguages?: readonly string[];
  maxConcurrency?: number;
};

type Probe = { expiresAt: number; health: NativeJudgeHealth; pending?: Promise<NativeJudgeHealth> };
const runtime = globalThis as typeof globalThis & {
  nativeJudgeProbes?: Map<string, Probe>;
  nativeJudgeCooldowns?: Map<string, number>;
};
const probes = runtime.nativeJudgeProbes ??= new Map<string, Probe>();
const busyUntil = runtime.nativeJudgeCooldowns ??= new Map<string, number>();
const healthKey = (node: NativeJudgeNode) => createHash('sha256').update(JSON.stringify([node.baseUrl, node.secret])).digest('hex');
const expectedLanguages = NATIVE_SUBMISSION_LANGUAGES.map(language => language.id);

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

export function nativeJudgeCapacity(node: NativeJudgeNode, health: NativeJudgeHealth) {
  return Math.min(node.concurrency, health.maxConcurrency ?? DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY);
}

function validNodeConcurrency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY
    && value <= MAX_NATIVE_JUDGE_NODE_CONCURRENCY;
}

function setHealth(node: NativeJudgeNode, health: NativeJudgeHealth, expiresAt: number) {
  if (probes.size >= 256) for (const [key, entry] of probes) {
    if (!entry.pending && entry.expiresAt <= Date.now()) probes.delete(key);
  }
  probes.set(healthKey(node), { health, expiresAt });
}

export function nativeJudgeNodeCoolingDown(node: NativeJudgeNode) {
  const key = healthKey(node);
  const expires = busyUntil.get(key);
  if (expires === undefined) return false;
  if (expires > Date.now()) return true;
  busyUntil.delete(key);
  return false;
}

export function noteNativeJudgeBusy(node: NativeJudgeNode, delayMs: number) {
  const now = Date.now();
  for (const [key, expires] of busyUntil) if (expires <= now) busyUntil.delete(key);
  const key = healthKey(node);
  busyUntil.set(key, Math.max(busyUntil.get(key) ?? 0, now + delayMs));
}

export function noteNativeJudgeFailure(node: NativeJudgeNode, status?: number) {
  if (status === 429) return;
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
        const body = await boundedJudgeJson(response, 1024) as Partial<Record<
          'ready' | 'revisionCache' | 'maxConcurrency' | 'testlibComparatorsOnly' | 'answerFileUpload' | 'submissionLanguages', unknown
        >> | null;
        const languageIds = body?.submissionLanguages;
        const correctLanguages = Array.isArray(languageIds) && languageIds.length === expectedLanguages.length
          && expectedLanguages.every(id => languageIds.includes(id));
        const currentWorker = body?.testlibComparatorsOnly === true && body.answerFileUpload === true;
        health = body?.ready === true && currentWorker && correctLanguages ? {
          ...ready,
          ...(body.revisionCache === true ? { revisionCache: true } : {}),
          testlibComparatorsOnly: true, answerFileUpload: true,
          submissionLanguages: expectedLanguages,
          ...(validNodeConcurrency(body.maxConcurrency) ? { maxConcurrency: body.maxConcurrency } : {}),
        } : { state: 'unavailable', checkedAt: ready.checkedAt,
          message: body?.ready !== true ? '节点尚未就绪' : !currentWorker
            ? '请升级判题节点以启用 testlib 比较器和答案文件'
            : '请升级判题节点以启用 C++23、C23、PyPy3 和 JDK 21' };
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
