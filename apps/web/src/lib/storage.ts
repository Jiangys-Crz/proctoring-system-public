import path from 'node:path';
import crypto from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, mkdir, rename, unlink, writeFile, realpath, stat } from 'node:fs/promises';
import { PutObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { optionalEnv } from './env';
import { getStorageSettings, type StorageSettings } from './settings';
import { withS3Client } from './s3-client-pool';

export interface StoredObject {
  objectPath: string;
  url?: string;
  provider: 'LOCAL' | 'S3';
}

export const LOCAL_RECORDING_STAGING = '.proctor-recording-staging';

export function isLocalRecordingStagingPath(filename: string) {
  return filename.split(/[\\/]/).some(part => part.toLowerCase() === LOCAL_RECORDING_STAGING);
}

export function isLiveRecordingObjectPath(key: string) {
  return /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/stream_[a-f0-9]{64}\.mp4$/.test(key);
}
export function isFullRecordingArchivePath(key: string) {
  return /^[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}\/full_[a-f0-9]{64}\.mp4$/.test(key);
}

function safeName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function encodeObjectKey(key: string) {
  return key.split('/').map(encodeURIComponent).join('/');
}

function mediaUrlSecret() {
  const secret = optionalEnv('MEDIA_URL_SECRET', optionalEnv('SESSION_SECRET', 'dev-session-secret-change-me'));
  if (process.env.NODE_ENV === 'production' && secret === 'dev-session-secret-change-me') throw new Error('媒体访问签名密钥未配置');
  return secret;
}

function signObjectKey(key: string, expiresAt: number) {
  return crypto.createHmac('sha256', mediaUrlSecret()).update(`${key}.${expiresAt}`).digest('base64url');
}

function localObjectKey(objectPath: string) {
  if (objectPath.startsWith('/api/uploads/file/')) {
    const raw = objectPath.slice('/api/uploads/file/'.length).split('?')[0] || '';
    return raw.split('/').map(decodeURIComponent).join('/');
  }
  return objectPath;
}

export function signedLocalObjectUrl(objectPath: string, ttlSeconds = 10 * 60) {
  const key = localObjectKey(objectPath);
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const encoded = encodeObjectKey(key);
  return `/api/uploads/file/${encoded}?exp=${expiresAt}&sig=${encodeURIComponent(signObjectKey(key, expiresAt))}`;
}

export function verifySignedLocalObjectUrl(key: string, exp: string | null, sig: string | null) {
  const expiresAt = Number(exp || 0);
  if (!Number.isSafeInteger(expiresAt) || !sig || expiresAt < Math.floor(Date.now() / 1000)) return false;
  const expected = signObjectKey(key, expiresAt);
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export async function publicObjectUrl(objectPath?: string | null, localTtlSeconds = 10 * 60) {
  if (!objectPath) return objectPath;
  if (isFullRecordingArchivePath(objectPath)) return signedLocalObjectUrl(objectPath, localTtlSeconds);
  if (/^(https?:|data:|blob:)/i.test(objectPath)) {
    return objectPath;
  }

  const settings = await getStorageSettings();
  if (settings.provider === 'S3' && settings.s3.publicBaseUrl) {
    return `${settings.s3.publicBaseUrl.replace(/\/$/, '')}/${encodeObjectKey(objectPath)}`;
  }
  return signedLocalObjectUrl(objectPath, localTtlSeconds);
}

export function validatedStorageKey(prefix: string, filename: string) {
  if (!prefix || prefix.includes('\\') || prefix.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) {
    throw new Error('存储路径不正确');
  }
  if (!filename || filename === '.' || filename === '..') throw new Error('存储文件名不正确');
  return `${prefix}/${filename}`;
}

/** Delete only a provider-independent key inside the configured upload store. */
export async function deleteStoredObject(key: string, destination?: StorageSettings) {
  if (!key || key.includes('\\') || key.includes('\0') || key.split('/').some(part => !part || part === '.' || part === '..') || /^(?:https?:|data:|blob:)/i.test(key)) {
    throw new Error('存储路径不正确');
  }
  const settings = destination || await getStorageSettings();
  if (settings.provider === 'S3') {
    if (!settings.s3.bucket || !settings.s3.accessKeyId || !settings.s3.secretAccessKey) throw new Error('对象存储未配置完整');
    await withS3Client(settings, client => client.send(new DeleteObjectCommand({ Bucket: settings.s3.bucket, Key: key }), { abortSignal: AbortSignal.timeout(10_000) }));
    return;
  }
  try {
    const root = await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir || './uploads'));
    const full = path.join(root, key);
    const resolved = await realpath(full);
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error('存储路径不正确');
    await unlink(full);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

/** Recheck evidence existence and size without trusting arbitrary URLs or following symlinks. */
export async function storedObjectExists(key: string, expectedSize: number, destination?: StorageSettings) {
  if (!key || key.includes('\\') || key.includes('\0') || key.split('/').some(part => !part || part === '.' || part === '..') || /^(?:https?:|data:|blob:)/i.test(key)) return false;
  const settings = destination || await getStorageSettings();
  try {
    if (settings.provider === 'S3') {
      if (!settings.s3.bucket || !settings.s3.accessKeyId || !settings.s3.secretAccessKey) return false;
      const info = await withS3Client(settings, client => client.send(new HeadObjectCommand({ Bucket: settings.s3.bucket, Key: key }), { abortSignal: AbortSignal.timeout(3000) }));
      return info.ContentLength === expectedSize;
    }
    const root = await realpath(path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir || './uploads'));
    const full = await realpath(path.join(root, key));
    if (!full.startsWith(`${root}${path.sep}`)) return false;
    const info = await stat(full);
    return info.isFile() && info.size === expectedSize;
  } catch { return false; }
}

type ObjectOptions = { filename: string; contentType?: string; prefix?: string; stableName?: boolean; immutable?: boolean };
type StagedObject = { filename: string; size: number; contentMd5?: string };

export function storeBuffer(buffer: Buffer, options: ObjectOptions, destination?: StorageSettings) {
  return storeObject(buffer, options, destination);
}

export function storeFile(file: StagedObject, options: ObjectOptions, destination?: StorageSettings) {
  return storeObject(file, options, destination);
}

async function storeObject(data: Buffer | StagedObject, options: ObjectOptions, destination?: StorageSettings) {
  const staged = Buffer.isBuffer(data) ? null : data;
  const settings = destination || await getStorageSettings();
  const prefix = options.prefix || 'uploads';
  const filename = options.stableName ? safeName(options.filename) : `${Date.now()}-${crypto.randomUUID()}-${safeName(options.filename)}`;
  const key = validatedStorageKey(prefix, filename);

  if (settings.provider === 'S3') {
    const bucket = settings.s3.bucket;
    const accessKeyId = settings.s3.accessKeyId;
    const secretAccessKey = settings.s3.secretAccessKey;
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('对象存储已启用，但 bucket/accessKeyId/secretAccessKey 未配置完整');
    }

    let contentMd5 = staged?.contentMd5;
    if (staged && !contentMd5) {
      const hash = crypto.createHash('md5');
      for await (const chunk of createReadStream(staged.filename)) hash.update(chunk);
      contentMd5 = hash.digest('base64');
    }
    const stream = staged ? createReadStream(staged.filename) : null;
    stream?.on('error', () => { /* The SDK handles errors while consuming the body. */ });
    const signal = AbortSignal.timeout(120_000);
    try {
      await withS3Client(settings, client => client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: stream || data as Buffer,
        ContentType: options.contentType,
        // Fixed-length PUT with a precomputed transport checksum is also
        // supported by S3-compatible services that reject aws-chunked bodies.
        ...(staged ? { ContentLength: staged.size, ContentMD5: contentMd5 } : {}),
        ...(options.immutable ? { IfNoneMatch: '*' } : {}),
      }), { abortSignal: signal }), staged ? 'WHEN_REQUIRED' : undefined);
    } catch (error) {
      // Match local atomic-link behavior: an immutable retry never rewrites
      // a complete object. Other failures must still reach the caller.
      if (!options.immutable || !error || typeof error !== 'object' || !('$metadata' in error)
        || (error.$metadata as { httpStatusCode?: number })?.httpStatusCode !== 412) throw error;
    } finally { stream?.destroy(); }
    return {
      objectPath: key,
      url: settings.s3.publicBaseUrl ? `${settings.s3.publicBaseUrl.replace(/\/$/, '')}/${key}` : undefined,
      provider: 'S3' as const
    };
  }

  const root = path.resolve(/* turbopackIgnore: true */ process.cwd(), settings.localUploadDir || './uploads');
  const fullPath = path.join(root, key);
  const stored = { objectPath: key, url: `/api/uploads/file/${encodeObjectKey(key)}`, provider: 'LOCAL' as const };
  await mkdir(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  if (staged && options.immutable) {
    try {
      // The private source file is closed and validated. Publish the very
      // same inode when staging and destination are on the same filesystem.
      await link(staged.filename, fullPath);
      return stored;
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error)) throw error;
      if (error.code === 'EEXIST') return stored;
      if (error.code !== 'EXDEV') throw error;
      // Settings may have changed during intake or mounted a subdirectory.
      // Retain the destination-side atomic copy/link fallback across volumes.
    }
  }
  // Publish complete files atomically, so a playback request cannot read a
  // half-written retry and a crash cannot replace valid evidence with a prefix.
  const temporaryPath = `${fullPath}.${crypto.randomUUID()}.tmp`;
  try {
    if (staged) {
      // A reflink is opportunistic; copyFile falls back for other filesystems.
      await copyFile(staged.filename, temporaryPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } else await writeFile(temporaryPath, data as Buffer, { mode: 0o600, flag: 'wx' });
    if (options.immutable) {
      try { await link(temporaryPath, fullPath); }
      catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error; }
    } else {
      await rename(temporaryPath, fullPath);
    }
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
  return stored;
}
