import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalMediaObjectKey } from './media-object-references';
import { withS3Client } from './s3-client-pool';
import type { StorageSettings } from './settings';

export const examCleanupIdentifier = /^[A-Za-z0-9_-]{1,128}$/;
const sharedUploadRoots = new Set(['qa', 'reactions', 'screen-control', 'desktop-releases']);

function missing(error: NodeJS.ErrnoException) {
  if (!error.code || !['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  return null;
}

async function* localFiles(root: string, prefix: string, depth = 0): AsyncGenerator<string> {
  const target = path.join(root, prefix);
  const info = await lstat(target).catch(missing);
  if (!info?.isDirectory() || !depth && await realpath(target).catch(missing) !== target) return;
  const directory = await opendir(target);
  for await (const entry of directory) {
    const file = `${prefix}/${entry.name}`;
    if (canonicalMediaObjectKey(file) !== file) continue;
    if (entry.isDirectory() && depth < 6) yield* localFiles(root, file, depth + 1);
    if (entry.isFile()) yield file;
  }
}

/** Collect only keys under an exact, application-owned exam namespace. */
export async function* examStorageFiles(examId: string, settings: StorageSettings) {
  if (!examCleanupIdentifier.test(examId)) throw new Error('考试存储路径无效');
  const prefixes = [`qa/${examId}`, `screen-control/${examId}`];
  if (!sharedUploadRoots.has(examId.toLowerCase())) prefixes.push(examId);
  if (examId.toLowerCase() !== 'logo-library') prefixes.push(`reactions/${examId}`);
  const localRoot = settings.provider === 'LOCAL' ? await realpath(path.resolve(settings.localUploadDir)).catch(missing) : null;
  for (const prefix of prefixes) {
    if (settings.provider === 'LOCAL') {
      if (localRoot) yield* localFiles(localRoot, prefix);
      continue;
    }
    let cursor: string | undefined;
    do {
      const page = await withS3Client(settings, client => client.send(new ListObjectsV2Command({
        Bucket: settings.s3.bucket, Prefix: `${prefix}/`, ContinuationToken: cursor, MaxKeys: 500,
      }), { abortSignal: AbortSignal.timeout(30_000) }));
      for (const { Key: key } of page.Contents ?? []) {
        if (key?.startsWith(`${prefix}/`) && canonicalMediaObjectKey(key) === key) yield key;
      }
      cursor = page.NextContinuationToken;
    } while (cursor);
  }
}
