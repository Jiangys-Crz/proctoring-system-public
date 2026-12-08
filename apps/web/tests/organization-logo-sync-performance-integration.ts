// This test needs an empty disposable catalog. All upstream images are generated locally.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';

const qaUrl = process.env.PERFORMANCE_TEST_DATABASE_URL;
assert.ok(qaUrl);
const database = new URL(qaUrl);
assert.equal(database.protocol, 'mysql:');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/);
const db = new PrismaClient({ datasourceUrl: qaUrl, log: [{ level: 'query', emit: 'event' }] });
const marker = randomUUID();
const folder = await mkdtemp(join(tmpdir(), 'proctor-org-sync-'));
process.env.PROCTOR_UPLOAD_DIR = join(folder, 'environment-default');
Object.assign(globalThis, { prisma: db });
const { getReactionBranding, getReactionBrandingView, REACTION_BRANDING_SETTING_KEY, refreshOrganizationCatalogIfDue, selectDefaultOrganizationLogo, syncOrganizationCatalog } = await import('../src/lib/reaction-branding');
const { readReactionAsset } = await import('../src/lib/reaction-presentation');
const { readContestLogoBytes } = await import('../src/lib/contest-image-data');
const { saveStorageSettings } = await import('../src/lib/settings');
const oldFetch = globalThis.fetch;
let queries: string[] = [];
db.$on('query', event => queries.push(event.query));

// Reject all backend storage traffic except the old object explicitly made
// available for migration. No SDK, filesystem or database calls are mocked.
let oldObject: { path: string; data: Buffer } | undefined;
const s3Requests: { method?: string; path: string }[] = [];
const s3 = createServer((req, res) => {
  const path = new URL(req.url!, 'http://localhost').pathname;
  s3Requests.push({ method: req.method, path });
  if (oldObject && path === oldObject.path && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': oldObject.data.length });
    res.end(req.method === 'GET' ? oldObject.data : undefined);
    return;
  }
  res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
});
let createdStorage = false;
try {
  assert.equal(await db.systemSetting.count({ where: { key: { in: ['storage', REACTION_BRANDING_SETTING_KEY] } } }), 0);
  await new Promise<void>((resolve, reject) => {
    s3.once('error', reject);
    s3.listen(0, '127.0.0.1', resolve);
  });
  await saveStorageSettings({ provider: 'S3', localUploadDir: folder, s3: {
    endpoint: 'http://127.0.0.1:' + (s3.address() as AddressInfo).port, bucket: 'qa-logos', region: 'us-east-1',
    forcePathStyle: true, accessKeyId: 'fixture', secretAccessKey: 'fixture',
  } });
  createdStorage = true;
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const schools = Array.from({ length: 205 }, (_, i) => ({ universityId: 1, schoolId: i + 1, schoolName: marker + i, logoFileId: i + 1 }));
  let images = 0, upstreamRequests = 0, upstreamOffline = false;
  globalThis.fetch = async source => {
    upstreamRequests++;
    if (upstreamOffline) throw new Error('association fixture offline');
    const { origin, pathname } = new URL(String(source));
    assert.equal(origin, new URL(process.env.CWNUPAA_EXTERNAL_API_BASE || 'https://www.example.org/api').origin);
    if (pathname === '/api/common/universities') return Response.json({ code: 200, data: [{ universityId: 1, universityName: marker, logoFileId: 1 }] });
    if (pathname === '/api/common/schools/1') return Response.json({ code: 200, data: schools });
    assert.match(pathname, /^\/api\/file\/image\/\d+$/);
    images++;
    return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } });
  };
  await syncOrganizationCatalog(marker);
  const inserts = queries.filter(q => /INSERT INTO .*ReactionLogo/.test(q)).length;
  assert.equal(inserts, 2);
  assert.equal(images, 205);
  const initial = await getReactionBranding();
  assert.equal(initial.organizations.length, 206);
  assert.equal(initial.organizations[0].logoId, initial.organizations[1].logoId);
  assert.equal(new Set(initial.organizations.map(row => row.logoId)).size, 205);
  assert.equal(await db.reactionLogo.count({ where: { createdById: marker } }), 205);
  const objects = await db.reactionLogo.findMany({ where: { createdById: marker }, select: { id: true, objectPath: true } });
  for (const { objectPath } of objects) {
    const bytes = await readFile(join(folder, objectPath));
    assert.equal((await sharp(bytes).metadata()).format, 'png');
  }
  await selectDefaultOrganizationLogo(initial.organizations[1].logoId);
  queries = [];
  schools.pop();
  await syncOrganizationCatalog(marker);
  const current = await getReactionBranding();
  assert.equal(images, 205);
  assert.equal(queries.filter(q => /INSERT INTO .*ReactionLogo/.test(q)).length, 0);
  assert.deepEqual(current.organizations, initial.organizations.slice(0, -1));
  assert.equal(current.defaultLogoId, initial.organizations[1].logoId);
  assert.equal(s3Requests.length, 0, 'sync and unchanged-file checks use the local volume');

  const logo = objects.find(row => row.id === current.defaultLogoId)!;
  const filename = join(folder, logo.objectPath);
  const saved = await readFile(filename);
  async function verifyOfflinePreview() {
    const before = upstreamRequests, beforeS3 = s3Requests.length;
    const view = await getReactionBrandingView();
    assert.equal(view.defaultBadge.previewUrl, '/api/settings/reaction-branding/logos/' + logo.id);
    assert.ok(view.organizations.every(org => org.previewUrl === '/api/settings/reaction-branding/logos/' + org.logoId));
    assert.deepEqual(await readReactionAsset('logo-library', logo.objectPath), saved);
    assert.deepEqual(Buffer.from(await readContestLogoBytes(logo.objectPath)), saved);
    assert.equal(upstreamRequests, before);
    assert.equal(s3Requests.length, beforeS3);
  }
  upstreamOffline = true;
  await assert.rejects(syncOrganizationCatalog(marker), /association fixture offline/);
  assert.deepEqual(await getReactionBranding(), current);
  await verifyOfflinePreview();

  // Recreate a previously synced catalog with one PNG in S3 only. Its old
  // database ID and key may already be referenced by saved exam presentations.
  const legacy = { version: 1, organizations: current.organizations, defaultLogoId: logo.id, syncedAt: new Date(0).toISOString() };
  await db.systemSetting.update({ where: { key: REACTION_BRANDING_SETTING_KEY }, data: { value: legacy } });
  oldObject = { path: '/qa-logos/' + logo.objectPath, data: saved };
  await rm(filename);
  await assert.rejects(refreshOrganizationCatalogIfDue(), /association fixture offline/);
  assert.deepEqual(await readFile(filename), saved);
  assert.deepEqual(await getReactionBranding(), legacy);
  assert.equal((await db.reactionLogo.findUniqueOrThrow({ where: { id: logo.id } })).objectPath, logo.objectPath);
  assert.ok(s3Requests.some(q => q.method === 'GET'));
  assert.ok(s3Requests.every(q => q.path === oldObject!.path));

  // A recent catalog should warm the local copy on startup without a
  // scheduled association directory request.
  await db.systemSetting.update({ where: { key: REACTION_BRANDING_SETTING_KEY }, data: { value: current } });
  await rm(filename);
  const beforeWarmup = upstreamRequests;
  await refreshOrganizationCatalogIfDue();
  assert.equal(upstreamRequests, beforeWarmup);
  assert.deepEqual(await readFile(filename), saved);
  oldObject = undefined;
  await verifyOfflinePreview();

  // If the old bucket cannot serve the file either, re-download just the
  // missing image from the association using its original database ID/key.
  await rm(filename);
  upstreamOffline = false;
  queries = [];
  await syncOrganizationCatalog(marker);
  const repaired = await getReactionBranding();
  assert.equal(images, 206);
  assert.deepEqual(repaired.organizations, current.organizations);
  assert.equal(repaired.defaultLogoId, logo.id);
  assert.equal(queries.filter(q => /INSERT INTO .*ReactionLogo/.test(q)).length, 0);
  assert.deepEqual(await readFile(filename), saved);
  upstreamOffline = true;
  await verifyOfflinePreview();
  console.log('205 local PNGs for 206 organizations; batched inserts, offline previews, S3 migration and same-key source recovery passed.');
} finally {
  globalThis.fetch = oldFetch;
  if (s3.listening) {
    s3.closeAllConnections();
    await new Promise<void>(resolve => s3.close(() => resolve()));
  }
  if (createdStorage) await db.systemSetting.delete({ where: { key: 'storage' } });
  const record = await db.systemSetting.findUnique({ where: { key: REACTION_BRANDING_SETTING_KEY } });
  if (record && JSON.stringify(record.value).includes(marker)) await db.systemSetting.delete({ where: { key: REACTION_BRANDING_SETTING_KEY } });
  await db.reactionLogo.deleteMany({ where: { createdById: marker } });
  await db.$disconnect();
  await rm(folder, { recursive: true, force: true });
}
