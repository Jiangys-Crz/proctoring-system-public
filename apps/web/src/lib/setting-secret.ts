import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AuthError } from './auth';

function encryptionKey(purpose: string) {
  const secret = process.env.SESSION_SECRET || '';
  if (secret.length < 32) throw new AuthError('请先配置至少 32 字符的会话密钥', 503);
  return createHash('sha256').update(purpose + ':v1:' + secret).digest();
}

export function sealSettingSecret(purpose: string, plaintext: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(purpose), iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(part => part.toString('base64url')).join('.');
}

export function openSettingSecret(purpose: string, ciphertext: string) {
  const parts = ciphertext.split('.').map(part => Buffer.from(part, 'base64url'));
  if (parts.length !== 3 || parts[0].length !== 12 || parts[1].length !== 16) throw new Error('密文格式错误');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(purpose), parts[0]);
  decipher.setAuthTag(parts[1]);
  return Buffer.concat([decipher.update(parts[2]), decipher.final()]).toString('utf8');
}
