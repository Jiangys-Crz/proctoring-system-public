import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { openReactionExportS3Object } from '../src/lib/reaction-export';
import { withS3Client } from '../src/lib/s3-client-pool';
import type { StorageSettings } from '../src/lib/settings';
import { GET as readRecordingObject } from '../src/app/api/uploads/file/[...key]/route';
import { prisma } from '../src/lib/db';
import { signedLocalObjectUrl } from '../src/lib/storage';

/** Local HTTP S3-protocol fixture only; no configured bucket or credentials. */
test('S3 body keeps its pool lease through destination churn and releases on cancellation', { timeout: 10000 }, async () => {
  let finishBody: (() => void) | undefined;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-length': '6', 'content-type': 'video/mp4' });
    if (request.method === 'HEAD') { response.end(); return; }
    response.write('abc');
    finishBody = () => response.end('def');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const settings = (index: number): StorageSettings => ({ provider: 'S3', localUploadDir: './unused', s3: {
    endpoint, region: 'us-east-1', bucket: 'isolated-fixture', accessKeyId: `fixture-${index}`, secretAccessKey: 'synthetic-test-only', forcePathStyle: true,
  } });
  try {
    const body = await openReactionExportS3Object(settings(0), 'reactions/fixture.mp4', new AbortController().signal);
    // This exceeds the pool's four-client budget while the first GET is open.
    for (let i = 1; i <= 5; i++) await withS3Client(settings(i), client => client.send(new HeadObjectCommand({ Bucket: 'isolated-fixture', Key: 'other.mp4' })));
    assert.equal(body.destroyed, false, 'a live response must not be evicted as an idle client');
    assert.ok(finishBody); finishBody();
    const chunks: Buffer[] = [];for await (const chunk of body) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString(), 'abcdef');
    const controller = new AbortController();
    const cancelled = await openReactionExportS3Object(settings(6), 'reactions/cancelled.mp4', controller.signal);
    const closed = new Promise<void>(resolve => cancelled.once('close', () => resolve()));
    controller.abort();await closed;assert.equal(cancelled.destroyed, true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('signed private S3 media can seek, and expired recordings stop resolving', async () => {
  let reads = 0;
  const server = createServer((request, response) => {
    reads++;
    assert.equal(request.headers.range, 'bytes=1-3');
    response.writeHead(206, { 'content-range': 'bytes 1-3/6', 'content-length': '3' });
    response.end('bcd');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const key = ['exam', 'candidate', `stream_${'a'.repeat(64)}.mp4`];
  const original = { setting: prisma.systemSetting.findUnique, segment: prisma.mediaSegment.findFirst, deletion: prisma.fileDeletionJob.findFirst };
  let available = true;
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'S3', s3: {
    endpoint, region: 'us-east-1', bucket: 'isolated-fixture', accessKeyId: 'fixture', secretAccessKey: 'synthetic-test-only', forcePathStyle: true,
  } } })) as unknown as typeof original.setting;
  prisma.mediaSegment.findFirst = (async () => available ? { id: 'segment' } : null) as unknown as typeof original.segment;
  prisma.fileDeletionJob.findFirst = (async () => null) as typeof original.deletion;
  const read = (parts = key) => readRecordingObject(new Request(new URL(signedLocalObjectUrl(parts.join('/')), 'http://localhost'), {
    headers: { range: 'bytes=1-3' },
  }), { params: Promise.resolve({ key: parts }) });
  try {
    const response = await read();
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 1-3/6');
    assert.equal(await response.text(), 'bcd');
    const voice = await read(['exam', 'candidate', 'voice', 'fixture.m4a']);
    assert.equal(voice.status, 206);
    assert.equal(await voice.text(), 'bcd');
    available = false;
    assert.equal((await read()).status, 404);
    assert.equal(reads, 2);
  } finally {
    prisma.systemSetting.findUnique = original.setting;
    prisma.mediaSegment.findFirst = original.segment;
    prisma.fileDeletionJob.findFirst = original.deletion;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
