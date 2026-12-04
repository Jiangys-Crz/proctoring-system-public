import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { prisma } from '../src/lib/db';
import { fullRecordingResponse, fullRecordingZipEntries } from '../src/lib/full-recordings';
import { streamStoredZip } from '../src/lib/stored-zip';
import { TextWriter, Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';

test('private S3 archives serve ranges and export the same MP4 bytes without public storage URLs', async () => {
  let contents = 'original';
  let reads = 0;
  const server = createServer((request, response) => {
    reads++;
    if (request.headers.range === 'bytes=1-3') {
      response.writeHead(206, { 'content-length': 3, 'content-range': 'bytes 1-3/' + contents.length });
      response.end(contents.slice(1, 4));
    } else { response.writeHead(200, { 'content-length': contents.length }); response.end(contents); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const original = prisma.systemSetting.findUnique;
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'S3', s3: {
    endpoint, region: 'us-east-1', bucket: 'fixture', accessKeyId: 'test', secretAccessKey: 'synthetic-test-only',
  } } })) as unknown as typeof original;
  const id = 'full_' + '1'.repeat(64), date = new Date();
  const track = { id, examId: 'exam', candidateId: 'student', objectPath: 'exam/student/' + id + '.mp4', byteSize: 8,
    ready: true, examNumber: '01', candidateName: '考生', memberName: null, channel: 'DESKTOP_SCREEN', windowStart: date, windowEnd: date, expiresAt: date };
  try {
    const request = new Request('http://localhost/full', { headers: { range: 'bytes=1-3' } });
    const range = await fullRecordingResponse(request, track, true);
    assert.equal(range.status, 206); assert.equal(range.headers.get('content-range'), 'bytes 1-3/8');
    assert.equal(await range.text(), 'rig'); assert.equal(reads, 1);
    const entries = await fullRecordingZipEntries([track]);
    const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await new Response(streamStoredZip(entries)).arrayBuffer())));
    try {
      const [entry] = await reader.getEntries(); assert.ok(!entry.directory);
      assert.equal(await entry.getData(new TextWriter()), contents);
    } finally { await reader.close(); }
    assert.equal(reads, 2);
    contents = 'short';
    await assert.rejects(fullRecordingResponse(request, track, true), /incomplete/);
  } finally {
    prisma.systemSetting.findUnique = original;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
