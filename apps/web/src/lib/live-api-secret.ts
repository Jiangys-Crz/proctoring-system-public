import { AuthError } from './auth';
import { liveApiKeyHash, validLiveApiKey } from './live-api-key';
import { openSettingSecret, sealSettingSecret } from './setting-secret';

export function sealLiveApiKey(key: string) {
  return sealSettingSecret('live-api-key', key);
}

export function revealLiveApiKey(ciphertext: string | null, hash: string) {
  if (!ciphertext) throw new AuthError('旧密钥仅保存了摘要，无法还原；请生成一个新密钥后使用重复复制功能', 409);
  try {
    const key = openSettingSecret('live-api-key', ciphertext);
    if (!validLiveApiKey(key) || liveApiKeyHash(key) !== hash) throw new Error();
    return key;
  } catch { throw new AuthError('直播密钥无法读取，请核对会话密钥配置或生成新密钥', 409); }
}
