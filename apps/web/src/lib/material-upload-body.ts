import busboy from 'busboy';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { UploadSecurityError } from './upload-security';

const maximumFileBytes = 80 * 1024 ** 2;
const maximumRequestBytes = 81 * 1024 ** 2;
const stagingPrefix = 'proctor-upload-';

/** Bound authenticated login uploads while streaming their bodies to a private file. */
export async function readMaterialUpload(request: Request, useS3: boolean) {
  if (Number(request.headers.get('content-length') || 0) > maximumRequestBytes) throw new UploadSecurityError('上传文件过大', 413);
  if (!request.body) throw new UploadSecurityError('缺少上传文件');
  if (request.signal.aborted) throw new UploadSecurityError('上传已取消，请重试', 408);
  let parser: ReturnType<typeof busboy>;
  try {
    parser = busboy({ headers: { 'content-type': request.headers.get('content-type') || '' },
      limits: { files: 1, fileSize: maximumFileBytes + 1, fields: 14, fieldSize: 4096, parts: 16 } });
  } catch { throw new UploadSecurityError('上传表单格式无效'); }

  const hash = createHash('sha256');
  const md5 = useS3 ? createHash('md5') : undefined;
  const directory = await mkdtemp(path.join(os.tmpdir(), stagingPrefix));
  const filename = path.join(directory, 'input.media');
  const dispose = () => rm(directory, { recursive: true, force: true });
  const cancelled = new AbortController();
  const deadline = AbortSignal.timeout(120_000);
  const signal = AbortSignal.any([request.signal, cancelled.signal, deadline]);
  const fields = new Map<string, string>();
  const prefix = Buffer.alloc(12);
  let size = 0, received = 0, failure: UploadSecurityError | undefined, storageError: unknown;
  let body: Promise<void> | undefined;
  let mimeType = '';
  const reject = (error: UploadSecurityError) => { failure ??= error; cancelled.abort(); };
  const badForm = () => reject(new UploadSecurityError('上传表单格式无效'));
  parser.on('field', (name, value, detail) => {
    if (detail.nameTruncated || detail.valueTruncated) { badForm(); return; }
    if (!fields.has(name)) fields.set(name, value);
  });
  parser.on('partsLimit', badForm).on('fieldsLimit', badForm).on('filesLimit', badForm);
  parser.on('file', (name, stream, info) => {
    if (name !== 'file' || body) {
      stream.on('error', () => { /* Cancellation also closes the rejected part. */ });
      stream.resume(); badForm(); return;
    }
    mimeType = info.mimeType;
    stream.on('limit', () => reject(new UploadSecurityError('上传文件过大', 413)));
    const digest = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      if (size < prefix.length) chunk.copy(prefix, size, 0, Math.min(chunk.length, prefix.length - size));
      size += chunk.length;
      hash.update(chunk);
      md5?.update(chunk);
      callback(null, chunk);
    } });
    // Handle rejection immediately so an I/O failure cannot leave the parser
    // stalled behind an unwritable file stream.
    body = pipeline(stream, digest, createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal }).catch(error => {
      if (signal.aborted) return;
      if (error && typeof error === 'object' && 'syscall' in error) storageError = error;
      else failure ??= error instanceof UploadSecurityError ? error : new UploadSecurityError('上传表单格式无效');
      cancelled.abort();
    });
  });
  const counted = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    received += chunk.length;
    if (received > maximumRequestBytes) { callback(new UploadSecurityError('上传文件过大', 413)); return; }
    callback(null, chunk);
  } });
  try {
    let parsingError: unknown;
    try { await pipeline(Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>), counted, parser, { signal }); }
    catch (error) {
      parsingError = error;
      cancelled.abort();
    }
    await body;
    if (request.signal.aborted) throw new UploadSecurityError('上传已取消，请重试', 408);
    if (deadline.aborted) throw new UploadSecurityError('上传超时，请重试', 408);
    if (failure) throw failure;
    if (storageError) throw storageError;
    if (parsingError instanceof UploadSecurityError) throw parsingError;
    if (parsingError) throw new UploadSecurityError('上传表单格式无效');
    if (!body) throw new UploadSecurityError('缺少上传文件');
    return { fields, file: { filename, type: mimeType, size, prefix, digest: hash.digest('hex'), contentMd5: md5?.digest('base64') }, dispose };
  } catch (error) {
    await dispose().catch(cleanupError => console.error('Failed to remove staged recording upload', cleanupError));
    throw error;
  }
}
