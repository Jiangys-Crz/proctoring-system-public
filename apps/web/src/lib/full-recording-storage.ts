import { open } from 'node:fs/promises';
import path from 'node:path';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, UploadPartCommand } from '@aws-sdk/client-s3';
import type { StorageSettings } from './settings';
import { withS3Client } from './s3-client-pool';
import { storeFile } from './storage';

export async function storeFullRecordingFile(file: { filename: string; size: number }, key: string, settings: StorageSettings) {
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw Error('Invalid full recording size');
  if (settings.provider !== 'S3' || file.size < 32 * 1024 * 1024) {
    await storeFile(file, { filename: path.posix.basename(key), prefix: path.posix.dirname(key), stableName: true, immutable: true, contentType: 'video/mp4' }, settings);
    return;
  }
  // Single PUT has a 5 GiB limit. Each part is replayable by the SDK, and
  // memory consumption is independent of the duration of the examination.
  const partSize = Math.max(16 * 1024 * 1024, Math.ceil(file.size / 10_000));
  const handle = await open(file.filename, 'r');
  try {
    await withS3Client(settings, async client => {
      const object = { Bucket: settings.s3.bucket, Key: key };
      const { UploadId } = await client.send(new CreateMultipartUploadCommand({ ...object, ContentType: 'video/mp4' }), { abortSignal: AbortSignal.timeout(30_000) });
      if (!UploadId) throw Error('Full recording multipart upload failed');
      const upload = { ...object, UploadId };
      try {
        const parts: { ETag: string; PartNumber: number }[] = [];
        const buffer = Buffer.allocUnsafe(partSize);
        for (let offset = 0; offset < file.size; offset += partSize) {
          const length = Math.min(partSize, file.size - offset);
          let filled = 0;
          while (filled < length) {
            const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
            if (!bytesRead) throw Error('Unexpected end of full recording');
            filled += bytesRead;
          }
          const PartNumber = parts.length + 1;
          const { ETag } = await client.send(new UploadPartCommand({ ...upload, PartNumber, ContentLength: length, Body: buffer.subarray(0, length) }),
            { abortSignal: AbortSignal.timeout(180_000) });
          if (!ETag) throw Error('Full recording part was not acknowledged');
          parts.push({ ETag, PartNumber });
        }
        await client.send(new CompleteMultipartUploadCommand({ ...upload, IfNoneMatch: '*', MultipartUpload: { Parts: parts } }), { abortSignal: AbortSignal.timeout(120_000) });
      } catch (error) {
        await client.send(new AbortMultipartUploadCommand(upload), { abortSignal: AbortSignal.timeout(30_000) }).catch(() => {});
        throw error;
      }
    }, 'WHEN_REQUIRED');
  } finally { await handle.close(); }
}
