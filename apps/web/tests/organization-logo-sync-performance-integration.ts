// This test needs an empty disposable catalog. All upstream images are generated locally.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
process.env.PROCTOR_UPLOAD_DIR = folder;
Object.assign(globalThis, { prisma: db });
const { getReactionBranding, REACTION_BRANDING_SETTING_KEY, selectDefaultOrganizationLogo, syncOrganizationCatalog } = await import('../src/lib/reaction-branding');
const oldFetch = globalThis.fetch;
let queries: string[] = [];
db.$on('query', event => queries.push(event.query));

try {
  assert.equal(await db.systemSetting.count({ where: { key: { in: ['storage', REACTION_BRANDING_SETTING_KEY] } } }), 0);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
  const schools = Array.from({ length: 205 }, (_, i) => ({ universityId: 1, schoolId: i + 1, schoolName: marker + i, logoFileId: i + 1 }));
  let images = 0;
  globalThis.fetch = async source => {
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
  await selectDefaultOrganizationLogo(initial.organizations[1].logoId);
  queries = [];
  schools.pop();
  await syncOrganizationCatalog(marker);
  const current = await getReactionBranding();
  assert.equal(images, 205);
  assert.equal(queries.filter(q => /INSERT INTO .*ReactionLogo/.test(q)).length, 0);
  assert.deepEqual(current.organizations, initial.organizations.slice(0, -1));
  assert.equal(current.defaultLogoId, initial.organizations[1].logoId);
  console.log('205 unique logo files / 206 organizations: 2 INSERTs; subsequent sync: 0 downloads and 0 INSERTs, default and shared logo IDs preserved.');
} finally {
  globalThis.fetch = oldFetch;
  const record = await db.systemSetting.findUnique({ where: { key: REACTION_BRANDING_SETTING_KEY } });
  if (record && JSON.stringify(record.value).includes(marker)) await db.systemSetting.delete({ where: { key: REACTION_BRANDING_SETTING_KEY } });
  await db.reactionLogo.deleteMany({ where: { createdById: marker } });
  await db.$disconnect();
  await rm(folder, { recursive: true, force: true });
}
