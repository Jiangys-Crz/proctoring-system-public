import { z } from 'zod';
import { AuthError } from './auth';
import { prisma } from './db';
import { openSettingSecret, sealSettingSecret } from './setting-secret';

const key = 'aiGrading';
const cipherPurpose = 'ai-grading-key';

function localProvider(url: URL) {
  const host = url.hostname;
  if (host === 'localhost' || host === '[::1]') return true;
  if (host.startsWith('[')) return /^\[(?:f[cd][a-f\d]{2}:|fe[89ab][a-f\d]:)/i.test(host);
  const octets = host.split('.');
  if (octets.length !== 4 || !octets.every(part => /^\d+$/.test(part))) return false;
  const [first, second] = octets.map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
}

function normalizeBaseUrl(value: string) {
  try {
    const url = new URL(value);
    const local = localProvider(url);
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))
      || !/^https?:\/\//i.test(value) || /[\\\s?#]/.test(value) || url.username || url.password) return null;
    const baseUrl = url.href.replace(/\/+$/, '');
    return baseUrl.endsWith('/chat/completions') ? null : baseUrl;
  } catch { return null; }
}

const baseUrl = z.string().trim().max(2048).transform((value, ctx) => {
  const result = normalizeBaseUrl(value);
  if (result) return result;
  ctx.addIssue({ code: 'custom', message: '请输入有效的 API 基础地址' });
  return z.NEVER;
});
const model = z.string().trim().min(1).max(255).regex(/^[^\s\x00-\x1f\x7f]+$/u);
const apiKey = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
export const AiGradingSettingsInput = z.union([
  z.object({ baseUrl, model, apiKey: apiKey.optional() }).strict(),
  z.object({ removeApiKey: z.literal(true) }).strict(),
]);
const storedSchema = z.object({ baseUrl, model, keyCiphertext: z.string().nullable() });
type Stored = z.infer<typeof storedSchema>;
const view = (row: Stored | null) => ({ baseUrl: row?.baseUrl ?? '', model: row?.model ?? '', hasApiKey: Boolean(row?.keyCiphertext) });
export type AiGradingSettingsView = ReturnType<typeof view>;

function read(value: unknown) {
  return value == null ? null : storedSchema.parse(value);
}
async function load() {
  const row = await prisma.systemSetting.findUnique({ where: { key }, select: { value: true } });
  return read(row?.value);
}

export async function getAiGradingSettingsView() {
  return view(await load());
}

/** Only the grading service receives the decrypted provider key. */
export async function getAiGradingSettings() {
  const config = await load();
  if (!config) return null;
  if (!config.keyCiphertext) {
    return localProvider(new URL(config.baseUrl)) ? { baseUrl: config.baseUrl, model: config.model, apiKey: '' } : null;
  }
  try {
    return { baseUrl: config.baseUrl, model: config.model, apiKey: openSettingSecret(cipherPurpose, config.keyCiphertext) };
  } catch {
    throw new AuthError('AI 接口密钥无法解密，请在系统设置中重新保存', 409);
  }
}

export async function saveAiGradingSettings(input: z.infer<typeof AiGradingSettingsInput>) {
  try {
    return await prisma.$transaction(async tx => {
      const row = await tx.systemSetting.findUnique({ where: { key }, select: { value: true } });
      const prior = read(row?.value);
      let config: Stored;
      if ('removeApiKey' in input) {
        if (!prior) return view(null);
        config = { ...prior, keyCiphertext: null };
      } else {
        if (prior?.keyCiphertext && prior.baseUrl !== input.baseUrl && !input.apiKey) {
          throw new AuthError('更换接口地址时，请输入新密钥或先移除原密钥', 400);
        }
        config = { baseUrl: input.baseUrl, model: input.model, keyCiphertext: input.apiKey ? sealSettingSecret(cipherPurpose, input.apiKey) : prior?.keyCiphertext ?? null };
      }
      await tx.systemSetting.upsert({ where: { key }, update: { value: config }, create: { key, value: config } });
      return view(config);
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && ['P2034', 'P2002'].includes(String(error.code))) {
      throw new AuthError('AI 接口配置已变更，请重新读取后保存', 409);
    }
    throw error;
  }
}
