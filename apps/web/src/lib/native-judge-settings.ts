import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from './db';
import { DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, MAX_NATIVE_JUDGE_NODE_CONCURRENCY } from './native-judge-limits';
import { createSettingCache } from './setting-cache';

const SETTING_KEY = 'native-judge-nodes';
export const MAX_NATIVE_JUDGE_NODES = 64;

export const NativeJudgeNodeId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, '判题节点编号无效');
const Secret = z.string().trim().regex(/^[A-Za-z0-9_-]{43,128}$/, '判题令牌须为 43–128 位字母、数字、短横线或下划线');
const BaseUrl = z.string().trim().max(512).transform((value, ctx) => {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\\\s?#]/.test(value)) throw new Error();
    return url.href.replace(/\/+$/, '');
  } catch {
    ctx.addIssue({ code: 'custom', message: '请输入有效的 HTTP 或 HTTPS 判题节点地址，地址不能含凭证、查询参数或片段' });
    return z.NEVER;
  }
});
const Concurrency = z.number().int().min(1).max(MAX_NATIVE_JUDGE_NODE_CONCURRENCY);

const NativeJudgeNodeSchema = z.object({
  id: NativeJudgeNodeId,
  name: z.string().trim().min(1).max(80),
  baseUrl: BaseUrl,
  enabled: z.boolean(),
  concurrency: Concurrency.default(DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY),
  secret: Secret.optional(),
});

function validateUniqueNodes(nodes: { id: string; baseUrl: string }[], ctx: z.RefinementCtx) {
  for (const key of ['id', 'baseUrl'] as const) {
    if (new Set(nodes.map(node => node[key])).size !== nodes.length) {
      ctx.addIssue({ code: 'custom', message: key === 'id' ? '判题节点编号重复' : '判题节点地址重复' });
    }
  }
}

const StoredNodes = z.array(NativeJudgeNodeSchema).max(MAX_NATIVE_JUDGE_NODES).superRefine(validateUniqueNodes);
const InputNodes = z.array(NativeJudgeNodeSchema.extend({ concurrency: Concurrency.optional() }))
  .max(MAX_NATIVE_JUDGE_NODES).superRefine(validateUniqueNodes);
export const SaveNativeJudgeNodesSchema = z.object({ nodes: InputNodes, revision: z.string().uuid().nullable().optional() });
const Stored = z.object({ nodes: StoredNodes, revision: z.string().uuid() });
export type NativeJudgeNode = z.infer<typeof NativeJudgeNodeSchema>;
type NativeJudgeSettings = { nodes: NativeJudgeNode[]; revision: string | null; usingDefault: boolean };

export class NativeJudgeSettingsError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const cache = createSettingCache<NativeJudgeSettings>();
const defaultBaseUrl = () => BaseUrl.parse(process.env.NATIVE_JUDGE_INTERNAL_URL || 'http://native-judge:4037');

function readSettings(value?: Prisma.JsonValue): NativeJudgeSettings {
  if (value !== undefined) return { ...Stored.parse(value), usingDefault: false };
  return { nodes: [NativeJudgeNodeSchema.parse({
    id: 'default', name: '默认判题机', enabled: true,
    baseUrl: defaultBaseUrl(),
    secret: process.env.NATIVE_JUDGE_INTERNAL_TOKEN || undefined,
  })], usingDefault: true, revision: null };
}

export async function getNativeJudgeSettings() {
  return cache.read(async () => {
    const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
    return readSettings(row?.value);
  });
}

export async function saveNativeJudgeSettings(input: z.infer<typeof SaveNativeJudgeNodesSchema>) {
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT \`key\` FROM SystemSetting WHERE \`key\` = ${SETTING_KEY} FOR UPDATE`;
      const row = await tx.systemSetting.findUnique({ where: { key: SETTING_KEY } });
      const current = readSettings(row?.value);
      if (input.revision !== undefined && input.revision !== current.revision) {
        throw new NativeJudgeSettingsError('判题节点配置已被修改，请刷新后再保存', 409);
      }
      const previous = new Map(current.nodes.map(node => [node.id, node]));
      const nodes = input.nodes.map((draft): NativeJudgeNode => {
        const prior = previous.get(draft.id);
        const node = { ...draft, concurrency: draft.concurrency ?? prior?.concurrency ?? DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY };
        if (!node.baseUrl.startsWith('https://') && (node.id !== 'default' || node.baseUrl !== defaultBaseUrl())) {
          throw new NativeJudgeSettingsError(`节点 ${node.name} 必须使用 HTTPS`);
        }
        if (node.secret) return node;
        if (prior?.baseUrl === node.baseUrl) return { ...node, secret: prior.secret };
        throw new NativeJudgeSettingsError(`节点 ${node.name} 需要配置判题令牌`);
      });
      const settings = { nodes, revision: randomUUID() };
      const value = { nodes: nodes.map(({ secret, ...node }) => ({ ...node, ...(secret ? { secret } : {}) })), revision: settings.revision };
      if (row) await tx.systemSetting.update({ where: { key: SETTING_KEY }, data: { value } });
      else await tx.systemSetting.create({ data: { key: SETTING_KEY, value } });
      return { ...settings, usingDefault: false };
    }, { isolationLevel: 'ReadCommitted' });
    cache.invalidate();
    return result;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(error.code)) {
      throw new NativeJudgeSettingsError('判题节点配置已被修改，请刷新后再保存', 409);
    }
    throw error;
  }
}
