import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { storeFullRecordingFile } from '../src/lib/full-recording-storage';
import type { StorageSettings } from '../src/lib/settings';

test('S3 assembles an immutable archive over 32 MiB and aborts failed multipart uploads', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'proctor-full-recording-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'recording.mp4');
  const mib = 1024 * 1024, size = 32 * mib + 397, expected = createHash('sha256');
  const fixture = await open(filename, 'wx');
  try {
    for (let offset = 0; offset < size; offset += mib) {
      const chunk = Buffer.alloc(Math.min(mib, size - offset), offset / mib);
      expected.update(chunk);
      await fixture.writeFile(chunk);
    }
  } finally { await fixture.close(); }
  const key = `exam/candidate/full_${'f'.repeat(64)}.mp4`;
  const uploads = new Map<string, { digest: ReturnType<typeof createHash>; sizes: number[]; etags: string[] }>();
  const aborted: string[] = [];
  let started = 0, published = '', rejectPart = false;
  const s3 = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    assert.equal(url.pathname, '/recordings/' + key);
    const id = url.searchParams.get('uploadId') || '';
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = String(++started);
      uploads.set(uploadId, { digest: createHash('sha256'), sizes: [], etags: [] });
      res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }
    const draft = uploads.get(id)!;
    assert.ok(draft, 'each mutation belongs to one active upload');
    if (req.method === 'DELETE') {
      aborted.push(id); uploads.delete(id); res.writeHead(204).end(); return;
    }
    if (req.method === 'PUT') {
      const part = Number(url.searchParams.get('partNumber'));
      assert.equal(part, draft.sizes.length + 1);
      const md5 = createHash('md5');
      let length = 0;
      for await (const chunk of req) { draft.digest.update(chunk); md5.update(chunk); length += chunk.length; }
      assert.equal(length, Number(req.headers['content-length']));
      if (rejectPart && part === 2) { res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>'); return; }
      const etag = '"' + md5.digest('hex') + '"';
      draft.sizes.push(length); draft.etags.push(etag);
      res.setHeader('ETag', etag); res.end(); return;
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['if-none-match'], '*');
    if (published) { res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>'); return; }
    let xml = '';
    for await (const chunk of req) xml += chunk;
    assert.deepEqual([...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(match => +match[1]), [1, 2, 3]);
    assert.deepEqual([...xml.matchAll(/<ETag>(.*?)<\/ETag>/g)].map(match => match[1].replaceAll('&quot;', '"')), draft.etags);
    assert.deepEqual(draft.sizes, [16 * mib, 16 * mib, 397]);
    published = draft.digest.digest('hex');
    uploads.delete(id);
    res.end('<CompleteMultipartUploadResult><ETag>"result"</ETag></CompleteMultipartUploadResult>');
  });
  await new Promise<void>(resolve => s3.listen(0, '127.0.0.1', resolve));
  t.after(() => { s3.closeAllConnections(); s3.close(); });
  const settings: StorageSettings = { provider: 'S3', localUploadDir: directory, s3: {
    endpoint: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`, bucket: 'recordings', region: 'us-east-1',
    accessKeyId: 'fixture', secretAccessKey: 'fixture', forcePathStyle: true,
  } };
  const store = () => storeFullRecordingFile({ filename, size }, key, settings);
  await store();
  assert.equal(published, expected.digest('hex'));
  const original = published;
  rejectPart = true;
  await assert.rejects(store(), { name: 'AccessDenied' });
  rejectPart = false;
  await assert.rejects(store(), { name: 'PreconditionFailed' });
  assert.deepEqual(aborted, ['2', '3']);
  assert.equal(uploads.size, 0);
  assert.equal(published, original);
});
