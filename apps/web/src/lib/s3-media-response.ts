import { Readable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { nodeReadableBody } from './node-readable-body';
import { borrowS3Client } from './s3-client-pool';
import type { StorageSettings } from './settings';

/** Support single byte ranges without loading a video into application memory. */
export function rangeRequest(header: string) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : undefined;
  const last = match[2] ? Number(match[2]) : undefined;
  if (first !== undefined && !Number.isSafeInteger(first) || last !== undefined && !Number.isSafeInteger(last)) return null;
  if (first === undefined ? !last : last !== undefined && first > last) return null;
  return { first, last };
}

export function byteRange(range: NonNullable<ReturnType<typeof rangeRequest>>, size: number) {
  const start = range.first ?? Math.max(0, size - range.last!);
  const end = range.first !== undefined && range.last !== undefined ? Math.min(size - 1, range.last) : size - 1;
  if (start > end || start >= size) return null;
  return { start, end };
}

export function storageStatus(error: unknown) {
  return error && typeof error === 'object' && '$metadata' in error
    ? (error.$metadata as { httpStatusCode?: number })?.httpStatusCode : undefined;
}

export async function s3MediaResponse(settings: StorageSettings, objectPath: string, request: Request, headers: Headers, retain: (release: () => void) => void) {
  const head = request.method === 'HEAD';
  const requestedRange = head ? null : request.headers.get('range');
  const range = requestedRange ? rangeRequest(requestedRange) : null;
  const invalidObject = () => new Response('Invalid object', { status: 502, headers: { 'cache-control': 'private, no-store' } });
  const invalidRange = (size: number) => {
    if (!Number.isSafeInteger(size) || size < 0) return invalidObject();
    headers.set('content-range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  };
  const bucket = settings.s3.bucket;
  if (!bucket || !settings.s3.accessKeyId || !settings.s3.secretAccessKey) return new Response('Storage unavailable', { status: 503 });
  const lease = borrowS3Client(settings);
  retain(lease.release);
  const key = { Bucket: bucket, Key: objectPath };
  const headObject = async () => Number((await lease.client.send(new HeadObjectCommand(key), { abortSignal: request.signal })).ContentLength);
  if (head || requestedRange && !range) {
    const size = await headObject();
    if (!Number.isSafeInteger(size) || size < 0) return invalidObject();
    if (!head) return invalidRange(size);
    headers.set('content-length', String(size));
    return new Response(null, { headers });
  }
  // S3 returns size and Content-Range with the bytes. Do not issue a HEAD
  // on every seek or download; only a rejected range needs it.
  const result = await lease.client.send(new GetObjectCommand({ ...key, ...(range ? { Range: requestedRange! } : {}) }), { abortSignal: request.signal })
    .catch(error => { if (storageStatus(error) === 416) return null; throw error; });
  if (!result) return invalidRange(await headObject());
  if (!result.Body) return new Response('Not found', { status: 404 });
  const body = result.Body instanceof Readable ? nodeReadableBody(result.Body) : result.Body.transformToWebStream();
  const size = Number(result.ContentLength);
  const reported = result.ContentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  const total = Number(reported?.[3]);
  const expected = range && Number.isSafeInteger(total) && total > 0 ? byteRange(range, total) : null;
  if (!Number.isSafeInteger(size) || size < 0 || range && (result.$metadata.httpStatusCode !== 206 || !expected
    || Number(reported?.[1]) !== expected.start || Number(reported?.[2]) !== expected.end || expected.end - expected.start + 1 !== size)) {
    void body.cancel().catch(() => {});
    return invalidObject();
  }
  headers.set('content-length', String(size));
  if (range) headers.set('content-range', result.ContentRange!);
  return new Response(body, { status: range ? 206 : 200, headers });
}
