import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ensureLocalOrganizationLogo, organizationLogoLocalStorage, reactionAssetKey, readReactionAsset, storeReactionAsset } from '../src/lib/reaction-presentation';
import type { StorageSettings } from '../src/lib/settings';

test('organization logos stay on disk with S3 enabled and existing keys survive recovery', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'organization-logo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#336699' } }).png().toBuffer();
  const file = new File([new Uint8Array(png)], 'fixture.png', { type: 'image/png' });
  const libraryKey = () => reactionAssetKey('logo-library', `${randomUUID()}.png`);
  const legacyKey = libraryKey(), corruptKey = libraryKey();
  let errorCode = 'NoSuchKey';
  let reads = 0, writes = 0;
  const server = createServer((request, response) => {
    if (request.method === 'PUT') {
      writes++;
      request.resume(); response.end();
      return;
    }
    reads++;
    const key = new URL(request.url!, 'http://localhost').pathname.slice('/fixture/'.length);
    if (key === legacyKey || key === corruptKey) {
      const data = key === legacyKey ? png : Buffer.concat([png.subarray(0, 8), png.subarray(-12)]);
      response.writeHead(200, { 'content-length': data.length, 'content-type': 'image/png' }); response.end(data);
    } else {
      response.writeHead(errorCode === 'AccessDenied' ? 403 : 404, { 'content-type': 'application/xml' });
      response.end(`<Error><Code>${errorCode}</Code><Message>fixture</Message></Error>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const storage: StorageSettings = { provider: 'S3', localUploadDir: root, s3: {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, region: 'us-east-1', bucket: 'fixture',
    accessKeyId: 'fixture', secretAccessKey: 'synthetic-test-only', forcePathStyle: true
  } };
  const local = organizationLogoLocalStorage(storage);
  assert.equal(local.provider, 'LOCAL');
  assert.equal(local.s3.accessKeyId, undefined);
  assert.equal(local.s3.secretAccessKey, undefined);
  const fresh = await storeReactionAsset('logo-library', file, 'logo', { storage, officialLogo: true });
  const freshBytes = await readFile(path.join(root, fresh.path));
  assert.deepEqual(await readReactionAsset('logo-library', fresh.path, storage), freshBytes);
  assert.equal(await ensureLocalOrganizationLogo(fresh.path, storage), true);
  assert.deepEqual([reads, writes], [0, 0]);

  const background = await storeReactionAsset('exam', file, 'background', { storage });
  assert.equal(writes, 1);
  await assert.rejects(readFile(path.join(root, background.path)), { code: 'ENOENT' });

  assert.equal(await ensureLocalOrganizationLogo(legacyKey, storage), true);
  assert.deepEqual(await readFile(path.join(root, legacyKey)), png);
  assert.deepEqual(await readReactionAsset('logo-library', legacyKey, storage), png);
  assert.equal(reads, 1);
  await rm(path.join(root, legacyKey));
  assert.deepEqual(await readReactionAsset('logo-library', legacyKey, storage), png);
  assert.equal(reads, 2);
  assert.deepEqual(await readFile(path.join(root, legacyKey)), png);
  await assert.rejects(ensureLocalOrganizationLogo(corruptKey, storage), /无法解码/);
  await assert.rejects(readFile(path.join(root, corruptKey)), { code: 'ENOENT' });
  const missingKey = libraryKey();
  assert.equal(await ensureLocalOrganizationLogo(missingKey, storage), false);
  for (errorCode of ['AccessDenied', 'NoSuchBucket']) {
    await assert.rejects(ensureLocalOrganizationLogo(missingKey, storage), { name: errorCode });
  }

  for (const partial of [Buffer.alloc(0), png.subarray(0, -12)]) {
    const countBeforeRepair: number = reads;
    const legacyPath = path.join(root, legacyKey);
    await writeFile(legacyPath, partial);
    assert.equal(await ensureLocalOrganizationLogo(legacyKey, storage), true);
    assert.deepEqual(await readFile(legacyPath), png);
    await writeFile(legacyPath, partial);
    assert.deepEqual(await readReactionAsset('logo-library', legacyKey, storage), png);
    assert.deepEqual(await readFile(legacyPath), png);
    assert.equal(reads, countBeforeRepair + 2);

    await writeFile(path.join(root, fresh.path), partial);
    assert.equal(await ensureLocalOrganizationLogo(fresh.path, local), false);
    await assert.rejects(readReactionAsset('logo-library', fresh.path, local));
    const repaired = await storeReactionAsset('logo-library', file, 'logo', { storage, officialLogo: true, officialLogoPath: fresh.path });
    assert.equal(repaired.path, fresh.path);
    assert.deepEqual(await readReactionAsset('logo-library', fresh.path, storage), freshBytes);
    assert.equal(reads, countBeforeRepair + 2);
  }
  await assert.rejects(storeReactionAsset('logo-library', file, 'logo', { storage, officialLogoPath: legacyKey }));
  await assert.rejects(storeReactionAsset('logo-library', file, 'logo', { storage, officialLogo: true, officialLogoPath: background.path }));
});
