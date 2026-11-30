import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { GET, HEAD } from '../src/app/api/uploads/file/[...key]/route';
import { prisma } from '../src/lib/db';
import { signedLocalObjectUrl } from '../src/lib/storage';

test('64 simultaneous range requests stream correct bytes and share same-key database checks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'proctor-download-load-'));
  const original = { setting: prisma.systemSetting.findUnique, jobs: prisma.fileDeletionJob.findFirst };
  const key = ['exam', 'candidate', 'fixture.mp4'];
  const content = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, offset) => offset % 251));
  await mkdir(path.join(root, ...key.slice(0, -1)), { recursive: true });
  await writeFile(path.join(root, ...key), content);
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'LOCAL', localUploadDir: root } })) as unknown as typeof original.setting;
  let queries = 0;
  prisma.fileDeletionJob.findFirst = (async () => { queries++; await sleep(5); return null; }) as unknown as typeof original.jobs;
  const requestUrl = new URL(signedLocalObjectUrl(key.join('/')), 'http://localhost');
  const context = { params: Promise.resolve({ key }) };
  try {
    const start = performance.now();
    await Promise.all(Array.from({ length: 64 }, async (_, index) => {
      const begin = index * 4096, end = begin + 65_535;
      const response = await GET(new Request(requestUrl, { headers: { range: `bytes=${begin}-${end}` } }), context);
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-range'), `bytes ${begin}-${end}/${content.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), content.subarray(begin, end + 1));
    }));
    assert.ok(queries < 16, `expected coalesced authorization lookups, got ${queries}`);
    const metadata = await HEAD(new Request(requestUrl, { method: 'HEAD' }), context);
    assert.equal(metadata.status, 200);
    assert.equal(metadata.headers.get('content-length'), String(content.length));
    assert.equal(metadata.body, null);
    console.log(`64 range downloads, ${queries} metadata lookups, ${Math.round(performance.now() - start)} ms`);
  } finally {
    prisma.systemSetting.findUnique = original.setting;
    prisma.fileDeletionJob.findFirst = original.jobs;
    await rm(root, { force: true, recursive: true });
  }
});
