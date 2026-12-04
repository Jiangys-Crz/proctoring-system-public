import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { NextApiRequest, NextApiResponse } from 'next';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import ts from 'typescript';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function loader(mocks: Record<string, unknown>) {
  const modules = new Map<string, any>();
  function load(file: string): any {
    if (modules.has(file)) return modules.get(file);
    const module = { exports: {} as any }; modules.set(file, module.exports);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    new Function('require', 'module', 'exports', code)((name: string) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('@/')) return load(resolve(web, 'src', `${name.slice(2)}.ts`));
      if (name.startsWith('.')) return load(resolve(dirname(file), `${name}.ts`));
      if (name === '@cwnupaa/proctor-shared/desktop-release') return load(resolve(web, '../../packages/shared/src/desktop-release.ts'));
      if (name === '@cwnupaa/proctor-shared') return load(resolve(web, '../../packages/shared/src/index.ts'));
      return createRequire(file)(name);
    }, module, module.exports);
    modules.set(file, module.exports); return module.exports;
  }
  return (file: string) => load(resolve(web, 'src', file));
}
async function fixture(t: any, admin = true) {
  const root = await mkdtemp(resolve(tmpdir(), 'desktop-release-test-'));
  const oldRoot = process.env.DESKTOP_RELEASE_DIR;
  process.env.DESKTOP_RELEASE_DIR = root;
  t.after(async () => { if (oldRoot) process.env.DESKTOP_RELEASE_DIR = oldRoot; else delete process.env.DESKTOP_RELEASE_DIR; await rm(root, { recursive: true, force: true }); });
  const rows = new Map<string, any>();
  const reservations = new Map<string, bigint>();
  const queued: string[] = [];
  function matches(key: string, where: any): boolean {
    if (where.OR) return where.OR.some((condition: any) => matches(key, condition));
    return where.key.in ? where.key.in.includes(key) : key.startsWith(where.key.startsWith);
  }
  let queue = Promise.resolve();
  const settings = {
    create: async ({ data }: any) => { assert(!rows.has(data.key)); rows.set(data.key, data); return data; },
    upsert: async ({ where, create }: any) => { if (!rows.has(where.key)) rows.set(where.key, create); return rows.get(where.key); },
    update: async ({ where, data }: any) => { const row = { ...rows.get(where.key), ...data }; rows.set(where.key, row); return row; },
    findUnique: async ({ where }: any) => rows.get(where.key) || null,
    findMany: async ({ where }: any) => [...rows.values()].filter(row => matches(row.key, where)),
    deleteMany: async ({ where }: any) => {
      const keys = [...rows.keys()].filter(key => matches(key, where));
      for (const key of keys) rows.delete(key);
      return { count: keys.length };
    },
  };
  const db: any = { systemSetting: settings, $queryRaw: async () => [], uploadReservation: {
    findUnique: async ({ where }: any) => reservations.has(where.id) ? { bytes: reservations.get(where.id) } : null,
    deleteMany: async ({ where }: any) => ({ count: Number(reservations.delete(where.id)) }),
  }, uploadBudget: { updateMany: async () => ({ count: 1 }) }, $transaction: (fn: any) => {
    const operation = queue.then(async () => { const snapshot = new Map(rows); try { return await fn(db); } catch (e) { rows.clear(); snapshot.forEach((value, key) => rows.set(key, value)); throw e; } });
    queue = operation.then(() => {}, () => {}); return operation;
  } };
  class AuthError extends Error { status = 403; }
  class UploadSecurityError extends Error { constructor(message: string, public status = 400) { super(message); } }
  const quotas: number[] = [];
  const load = loader({ './db': { prisma: db }, '@/lib/auth': { AuthError, requireSuperAdmin: async () => { if (!admin) throw new AuthError('denied'); return { id: 'admin' }; } },
    './upload-security': { UploadSecurityError, consumeRateLimit: async () => {}, reserveUploadBytes: async (_scope: string, bytes: number, _limit: number, id: string) => {
      quotas.push(bytes); reservations.set(id, BigInt(bytes));
    } },
    '@/lib/upload-security': { UploadSecurityError },
    './file-deletion': { deletionStorage: (value: unknown) => value, queueFileDeletion: async (_db: unknown, job: { objectPath: string }) => { queued.push(job.objectPath); } },
  });
  return { load, lib: load('lib/desktop-releases.ts'), root, rows, quotas, reservations, settings, queued };
}
function executable() { const bytes = Buffer.alloc(2048, 7); bytes.write('MZ'); bytes.writeUInt32LE(128, 60); bytes.write('PE\0\0', 128); return bytes; }
function uploadRequest(bytes: Buffer, target = 'windows', channel = 'public', version = '0.1.21', length = bytes.length, runtime?: string) {
  const url = new URL(`http://localhost:4031/api/settings/desktop-releases/upload?channel=${channel}&target=${target}&kind=installer&version=${version}`);
  if (runtime) url.searchParams.set('runtime', runtime);
  return new Request(url, { method: 'POST', headers: { 'content-length': String(length) }, body: new Uint8Array(bytes).buffer });
}
const publish = (asset: any, overrides = {}) => ({ channel: asset.channel, target: asset.target, version: asset.version, installationMode: 'manual', notes: '更新说明', installerId: asset.id, updateId: asset.id, ...overrides });
const download = (f: any, filename: string, range?: string) => f.load('pages/api/desktop/releases/files/[filename].ts').publishedDesktopDownload(new Request('http://localhost:4031/file', { headers: range ? { range } : {} }), filename);

test('upload and publish reject unauthorized and foreign-origin requests before reading the body', async t => {
  const f = await fixture(t, false);
  for (const file of ['app/api/settings/desktop-releases/upload/route.ts', 'app/api/settings/desktop-releases/route.ts']) {
    const request = uploadRequest(executable()); request.json = async () => assert.fail('must authenticate before body parsing');
    assert.equal((await f.load(file).POST(request)).status, 403); assert.equal(request.bodyUsed, false);
  }
  const deleting = uploadRequest(executable()); deleting.json = async () => assert.fail('authenticate before parsing deletion');
  assert.equal((await f.load('app/api/settings/desktop-releases/route.ts').DELETE(deleting)).status, 403);
  assert.equal(f.rows.size, 0);
});
test('raw streaming checks format, declared size, quota and hash; failed uploads leave no files', async t => {
  const f = await fixture(t);
  for (const request of [uploadRequest(Buffer.alloc(2048)), uploadRequest(executable(), 'windows', 'public', '0.1.21', 1024), uploadRequest(executable(), 'windows', 'public', '0.1.21', 4096)]) {
    await assert.rejects(f.lib.uploadDesktopArtifact(request, 'admin')); assert.equal((await readdir(f.root)).length, 0);
  }
  assert.equal(f.reservations.size, 0, 'uploads without a file must release their reserved bytes');
  const origin = uploadRequest(executable()); origin.headers.set('origin', 'https://evil.example');
  assert.equal((await f.load('app/api/settings/desktop-releases/upload/route.ts').POST(origin)).status, 403); assert.equal(origin.bodyUsed, false);
  const asset = await f.lib.uploadDesktopArtifact(uploadRequest(executable()), 'admin');
  assert.equal(asset.sha512, createHash('sha512').update(executable()).digest('base64'));
  assert.equal(f.quotas.at(-1), executable().length); assert.deepEqual(await readdir(f.root), [asset.id + '.exe']);
  assert.equal((await download(f, asset.id + '.exe')).status, 404); // Drafts remain private.
});

test('canceled installer releases its admission slot for a queued installer upload', async t => {
  const f = await fixture(t);
  function stalled() {
    const disconnected = new AbortController();
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const body = new ReadableStream<Uint8Array>({ pull() { reading(); return new Promise<void>(() => {}); } }, { highWaterMark: 0 });
    const input: RequestInit & { duplex: 'half' } = { method: 'POST', duplex: 'half', signal: disconnected.signal,
      body, headers: { 'content-length': '2048' } };
    const request = new Request(uploadRequest(executable()).url, input);
    const upload = f.lib.uploadDesktopArtifact(request, 'admin');
    return { upload, disconnected, started };
  }
  const first = stalled();
  const second = stalled();
  const firstResult = assert.rejects(first.upload, { status: 408 });
  const secondResult = assert.rejects(second.upload, { status: 408 });
  try {
    await Promise.all([first.started, second.started]);
    const queued = uploadRequest(executable());
    const published = f.lib.uploadDesktopArtifact(queued, 'admin');
    assert.equal(queued.bodyUsed, false);
    first.disconnected.abort();
    await firstResult;
    const asset = await published;
    assert.equal(f.reservations.size, 2, 'the canceled transfer freed its unused reservation');
    assert.ok((await readdir(f.root)).includes(asset.id + '.exe'));
  } finally {
    first.disconnected.abort();
    second.disconnected.abort();
    await Promise.all([firstResult, secondResult]);
  }
  assert.equal(f.reservations.size, 1);
});

test('installer orphan audit queues aged UUID files and preserves drafts, active pointers, old downloads and fresh writes', async t => {
  const f = await fixture(t);
  const now = new Date('2026-11-30T09:00:00Z');
  const old = new Date('2026-11-28T09:00:00Z');
  async function put(name: string, time = old) {
    const filename = resolve(f.root, name);
    await writeFile(filename, 'bytes');
    await utimes(filename, time, time);
    return name;
  }
  const orphans = [await put(randomUUID() + '.partial'), await put(randomUUID() + '.exe')];
  const draft = randomUUID(), released = randomUUID(), legacy = randomUUID();
  await put(draft + '.dmg');
  await put(released + '.exe');
  await put(legacy + '.zip');
  await put(randomUUID() + '.partial', now);
  await put('operator-notes.txt');
  await symlink(resolve(f.root, 'operator-notes.txt'), resolve(f.root, randomUUID() + '.exe'));
  for (const [key, value] of [['desktop.asset.' + draft, {}], ['desktop.published.' + released, {}],
    ['desktop.active.legacy.mac-arm64', { update: { id: legacy } }]] as const) f.rows.set(key, { key, value });
  assert.deepEqual(await f.lib.auditDesktopReleaseOrphans({ now }), { count: 2, bytes: 10, queued: 0 });
  assert.deepEqual(await f.lib.auditDesktopReleaseOrphans({ now, apply: true }), { count: 2, bytes: 10, queued: 2 });
  assert.deepEqual([...f.queued].sort(), orphans.sort());
});

test('an installer file survives a lost metadata write response when the row committed', async t => {
  const f = await fixture(t);
  const create = f.settings.create;
  f.settings.create = async (input: any) => { await create(input); throw new Error('database response lost'); };
  await assert.rejects(f.lib.uploadDesktopArtifact(uploadRequest(executable()), 'admin'), /response lost/);
  const [record] = f.rows.values();
  assert.deepEqual(await readdir(f.root), [record.value.id + '.exe']);
  assert.deepEqual(await f.lib.auditDesktopReleaseOrphans({ now: new Date(Date.now() + 3 * 86400_000), apply: true }),
    { count: 0, bytes: 0, queued: 0 });
});

test('a legacy release can delete both artifact IDs and its shared pointer in one batch', async t => {
  const f = await fixture(t);
  const first = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'public', '0.1.9'), 'admin');
  const alternate = { ...first, id: randomUUID(), kind: 'update' };
  const alternateKey = 'desktop.asset.' + alternate.id;
  f.rows.set(alternateKey, { key: alternateKey, value: alternate });
  const current = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'public', '0.1.10'), 'admin');
  const active = await f.lib.publishDesktopRelease(publish(current));
  const oldKey = 'desktop.active.intranet.windows';
  f.rows.set(oldKey, { key: oldKey, value: { ...active, version: first.version, installer: first, update: alternate } });
  assert.deepEqual(await f.lib.deleteDesktopArtifacts([first.id, alternate.id], 'admin'), { removed: 2 });
  assert.equal(f.rows.has(oldKey), false);
  assert.deepEqual([...f.queued].sort(), [first.id + '.exe', alternate.id + '.exe'].sort());
  assert.equal((await f.lib.getDesktopReleases())[0].version, current.version);
});
test('publication binds target and version in one stream, increments atomically and preserves historical downloads', async t => {
  const f = await fixture(t);
  const first = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'public', '0.1.9'), 'admin');
  for (const patch of [{ target: 'mac-arm64' }, { version: '0.1.10' }]) await assert.rejects(f.lib.publishDesktopRelease(publish(first, patch)));
  assert.equal((await f.lib.getDesktopReleases()).length, 0);
  await f.lib.publishDesktopRelease(publish(first));
  await assert.rejects(f.lib.publishDesktopRelease(publish(first)), /必须高于/);
  const newer = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'public', '0.1.10'), 'admin');
  const results = await Promise.allSettled([f.lib.publishDesktopRelease(publish(newer)), f.lib.publishDesktopRelease(publish(newer))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await f.lib.getDesktopReleases('public'))[0].version, '0.1.10');
  const intranet = (await f.lib.getDesktopReleases('intranet'))[0];
  assert.equal(intranet.version, '0.1.10');
  assert.equal(intranet.installer.id, (await f.lib.getDesktopReleases('public'))[0].installer.id);
  assert.equal(intranet.feedUrl, '/api/desktop/updates/intranet/windows/');
  const old = await download(f, first.id + '.exe'); assert.equal(old.status, 200); assert.deepEqual(Buffer.from(await old.arrayBuffer()), executable());
  assert(!JSON.stringify(await f.lib.getDesktopReleases()).includes(f.root));
});
test('Mac DMG publication and immutable file downloads handle exact, suffix and invalid ranges safely', async t => {
  const f = await fixture(t);
  const dmg = Buffer.alloc(2048); dmg.write('koly', dmg.length - 512);
  const asset = await f.lib.uploadDesktopArtifact(uploadRequest(dmg, 'mac-arm64', 'intranet'), 'admin'); await f.lib.publishDesktopRelease(publish(asset));
  const name = asset.id + '.dmg';
  for (const [range, expected] of [['bytes=0-9', dmg.subarray(0, 10)], ['bytes=-512', dmg.subarray(-512)]] as const) {
    const response = await download(f, name, range); assert.equal(response.status, 206); assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  }
  for (const range of ['bytes=-0', 'bytes=2048-', 'bytes=8-3', 'bytes=0-1,5-9']) assert.equal((await download(f, name, range)).status, 416);
  for (const filename of ['../.env', asset.id + '.exe', '00000000-0000-4000-8000-000000000000.dmg']) assert.equal((await download(f, filename)).status, 404);
  await truncate(f.lib.artifactPath(asset), 10); assert.equal((await download(f, name)).status, 503);
});
test('installed updaters receive the published byte count on GET, HEAD and range requests over HTTP', async t => {
  const f = await fixture(t);
  const bytes = executable();
  const asset = await f.lib.uploadDesktopArtifact(uploadRequest(bytes), 'admin');
  // Exercise the Pages API adapter through the same Node API resolver used by Next.
  const { apiResolver } = createRequire(import.meta.url)('next/dist/server/api-utils/node/api-resolver');
  const handler = f.load('pages/api/desktop/releases/files/[filename].ts').default;
  const prefix = '/api/desktop/releases/files/';
  const server = createServer((req, res) => {
    const filename = req.url?.slice(prefix.length);
    void apiResolver(req as NextApiRequest, res as NextApiResponse, { filename }, { default: handler, config: { api: { bodyParser: false, responseLimit: false } } }, {}, false);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}${prefix}${asset.id}.exe`;
  assert.equal((await fetch(url)).status, 404, 'unpublished files stay private');
  await f.lib.publishDesktopRelease(publish(asset));
  const head = await fetch(url, { method: 'HEAD', headers: { range: 'bytes=10-20' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const full = await fetch(url, { headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(bytes.length));
  assert.equal(full.headers.get('content-encoding'), null);
  assert.equal(full.headers.get('transfer-encoding'), null);
  assert.match(full.headers.get('cache-control') || '', /no-transform/);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(createHash('sha512').update(Buffer.from(await full.arrayBuffer())).digest('base64'), asset.sha512);
  const partial = await fetch(url, { headers: { range: 'bytes=10-20', 'if-range': head.headers.get('etag')! } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-length'), '11');
  assert.equal(partial.headers.get('content-range'), `bytes 10-20/${bytes.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(10, 21));
  const invalid = await fetch(url, { headers: { range: `bytes=${bytes.length}-` } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-length'), '0');
  assert.equal(invalid.headers.get('content-range'), `bytes */${bytes.length}`);
  const stale = await fetch(url, { headers: { range: 'bytes=10-20', 'if-range': '"different-version"' } });
  assert.equal(stale.status, 200);
  assert.equal((await stale.arrayBuffer()).byteLength, bytes.length);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('published versions reject outdated desktop logins on every network address', async t => {
  const f = await fixture(t);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost:4031', 'win32 10.0', '0.1.20'), true);
  const asset = await f.lib.uploadDesktopArtifact(uploadRequest(executable()), 'admin'); await f.lib.publishDesktopRelease(publish(asset));
  for (const [os, version] of [['win32 10.0', '0.1.20'], ['win32 10.0', undefined], ['darwin 25.0', '0.1.21'], [undefined, '0.1.21']]) {
    assert.equal(await f.lib.isPublishedDesktopVersion('localhost:4031', os, version), false);
  }
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost:4031', 'win32 10.0', '0.1.21'), true);
  assert.equal(await f.lib.isPublishedDesktopVersion('legacy-proctor.example.test', 'win32 10.0', '0.1.20'), false);
});


test('legacy public and intranet releases resolve to the highest version and canonical publication prevents downgrades', async t => {
  const f = await fixture(t);
  const first = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'public', '0.1.9'), 'admin');
  await f.lib.publishDesktopRelease(publish(first));
  const value = f.rows.get('desktop.active.unified.windows').value;
  f.rows.delete('desktop.active.unified.windows');
  f.rows.set('desktop.active.public.windows', { key: 'desktop.active.public.windows', value });
  const newer = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'intranet', '0.1.10'), 'admin');
  const legacy = { ...newer, channel: 'intranet' };
  f.rows.set('desktop.asset.' + legacy.id, { key: 'desktop.asset.' + legacy.id, value: legacy });
  f.rows.set('desktop.published.' + legacy.id, { key: 'desktop.published.' + legacy.id, value: legacy });
  f.rows.set('desktop.active.intranet.windows', { key: 'desktop.active.intranet.windows', value: { ...value, channel: 'intranet', version: '0.1.10', installer: legacy, update: legacy } });
  for (const channel of ['public', 'intranet']) {
    const release = (await f.lib.getDesktopReleases(channel))[0];
    assert.equal(release.version, '0.1.10'); assert.equal(release.installer.id, legacy.id);
    const feed = f.load('app/api/desktop/updates/[channel]/[target]/[filename]/route.ts');
    const response = await feed.GET(new Request('http://localhost/feed'), { params: Promise.resolve({ channel, target: 'windows', filename: 'latest.yml' }) });
    assert.equal(response.status, 200); assert.match(await response.text(), /0.1.10/);
  }
  assert.equal((await f.lib.getDesktopReleases()).length, 1);
  assert.equal((await f.lib.getDesktopArtifacts()).find((item: any) => item.id === legacy.id).channel, 'public');
  assert.equal((await download(f, legacy.id + '.exe')).status, 200);
  await assert.rejects(f.lib.publishDesktopRelease(publish(newer)), /必须高于/);
  const next = await f.lib.uploadDesktopArtifact(uploadRequest(executable(), 'windows', 'intranet', '0.1.11'), 'admin');
  assert.match(next.name, /unified/);
  await f.lib.publishDesktopRelease(publish(next, { channel: 'intranet' }));
  assert.equal(f.rows.get('desktop.active.unified.windows').value.channel, 'public');
  assert.equal((await f.lib.getDesktopReleases('intranet'))[0].version, '0.1.11');
  assert.equal(await f.lib.isPublishedDesktopVersion('legacy-proctor.example.test', 'win32 10.0', '0.1.10'), false);
  assert.equal(await f.lib.isPublishedDesktopVersion('proctoring.example.org', 'win32 10.0', '0.1.11'), true);
  assert.equal(f.lib.desktopReleaseChannel('legacy-proctor.example.test'), 'public');
  assert.equal((await download(f, first.id + '.exe')).status, 200, 'historical download IDs remain valid');
});


test('a fixed-runtime release before 2.0.0 stays on its own update feed', async t => {
  const f = await fixture(t);
  const runtime = 'wx-webview2-109';
  const legacy = await f.lib.uploadDesktopArtifact(uploadRequest(executable()), 'admin');
  await f.lib.publishDesktopRelease(publish(legacy));

  const manifest = f.load('app/api/desktop/releases/route.ts');
  const updates = f.load('app/api/desktop/updates/[channel]/[target]/[filename]/route.ts');
  const admin = f.load('app/api/settings/desktop-releases/route.ts');
  const manifestFor = (query = '') => manifest.GET(new Request('http://localhost/api/desktop/releases?channel=public' + query));
  const feedFor = (query = '') => updates.GET(new Request('http://localhost/feed' + query), {
    params: Promise.resolve({ channel: 'public', target: 'windows', filename: 'latest.yml' }),
  });

  assert.equal((await (await manifestFor('&runtime=' + runtime)).json()).data[0].installer.id, legacy.id);
  assert.equal((await feedFor('?runtime=' + runtime)).status, 404);
  const payload = executable();
  const fixed = await f.lib.uploadDesktopArtifact(uploadRequest(payload, 'windows', 'public', '0.1.22', payload.length, runtime), 'admin');
  await assert.rejects(f.lib.publishDesktopRelease(publish(legacy, { runtime })), /对应/);
  await assert.rejects(f.lib.publishDesktopRelease(publish(fixed)), /对应/);

  const response = await admin.POST(new Request('http://localhost/api/settings/desktop-releases', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(publish(fixed, { runtime })),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].runtime, runtime);

  const plain = (await (await manifestFor()).json()).data[0];
  const pinned = (await (await manifestFor('&runtime=' + runtime)).json()).data[0];
  assert.equal(plain.installer.id, legacy.id);
  assert.equal('runtime' in plain, false);
  assert.equal(pinned.installer.id, fixed.id);
  assert.equal(pinned.runtime, runtime);
  const plainFeed = await (await feedFor()).json();
  const pinnedFeed = await (await feedFor('?runtime=' + runtime)).json();
  assert.equal(plainFeed.version, legacy.version);
  assert.equal('runtime' in plainFeed, false);
  assert.equal(pinnedFeed.version, fixed.version);
  assert.equal(pinnedFeed.runtime, runtime);
  assert.equal((await manifestFor('&runtime=unknown')).status, 400);
  assert.equal((await feedFor('?runtime=unknown')).status, 404);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', legacy.version), true);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', fixed.version), false);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', fixed.version, runtime), true);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', legacy.version, runtime), false);
  assert.equal((await f.lib.getDesktopArtifacts()).some((asset: any) => asset.id === fixed.id), false);
  assert.equal((await f.lib.getDesktopArtifacts(runtime))[0].status, 'active');
});

test('Electron update checks resolve published 2.0.0 installers for their platform', async t => {
  const f = await fixture(t);
  const manifest = f.load('app/api/desktop/releases/route.ts');
  const updates = f.load('app/api/desktop/updates/[channel]/[target]/[filename]/route.ts');
  const mac = Buffer.alloc(2048);
  mac.write('koly', mac.length - 512);
  const platforms = [
    { target: 'windows', runtime: 'wx-webview2-109', bytes: executable(), extension: 'exe', feed: 'latest.yml' },
    { target: 'mac-arm64', runtime: 'wx-wkwebview', bytes: mac, extension: 'dmg', feed: 'latest-mac.yml' },
    { target: 'mac-x64', runtime: 'wx-wkwebview', bytes: mac, extension: 'dmg', feed: 'latest-mac.yml' },
  ];

  for (const { target, runtime, bytes, extension, feed } of platforms) {
    const legacy = await f.lib.uploadDesktopArtifact(uploadRequest(bytes, target, 'public', '1.0.17'), 'admin');
    await f.lib.publishDesktopRelease(publish(legacy));
    const native = await f.lib.uploadDesktopArtifact(uploadRequest(bytes, target, 'public', '2.0.0', bytes.length, runtime), 'admin');
    await f.lib.publishDesktopRelease(publish(native, { runtime }));

    for (const channel of ['public', 'intranet']) {
      const response = await manifest.GET(new Request(`http://localhost/api/desktop/releases?channel=${channel}`));
      assert.equal(response.status, 200);
      const upgrade = (await response.json()).data.find((item: any) => item.target === target);
      assert.equal(upgrade.version, '2.0.0');
      assert.equal(upgrade.installationMode, 'manual');
      assert.equal(upgrade.update.url, `/api/desktop/releases/files/${native.id}.${extension}`);
      assert.equal(upgrade.feedUrl, `/api/desktop/updates/${channel}/${target}/`);
      const metadata = await updates.GET(new Request('http://localhost' + upgrade.feedUrl + feed), {
        params: Promise.resolve({ channel, target, filename: feed }),
      });
      assert.equal(metadata.status, 200);
      assert.deepEqual((await metadata.json()).files, [{ url: upgrade.update.url, sha512: native.sha512, size: native.size }]);
    }

    assert.equal((await f.lib.getDesktopReleases()).find((item: any) => item.target === target).installer.id, legacy.id);
    assert.equal((await f.lib.getDesktopReleases(undefined, runtime, false)).find((item: any) => item.target === target).installer.id, native.id);
    assert.equal((await download(f, legacy.id + '.' + extension)).status, 200);

    const electron = await f.lib.uploadDesktopArtifact(uploadRequest(bytes, target, 'public', native.version), 'admin');
    await f.lib.publishDesktopRelease(publish(electron));
    const restored = await manifest.GET(new Request('http://localhost/api/desktop/releases?channel=public'));
    const active = (await restored.json()).data.find((item: any) => item.target === target);
    assert.equal(active.installer.id, electron.id);
    assert.equal((await f.lib.getDesktopUpdaterReleases('public', runtime, false)).find((item: { target: string }) => item.target === target)?.installer.id, native.id);
    const metadata = await updates.GET(new Request('http://localhost' + active.feedUrl + feed), {
      params: Promise.resolve({ channel: 'public', target, filename: feed }),
    });
    assert.deepEqual((await metadata.json()).files, [{ url: active.update.url, sha512: electron.sha512, size: electron.size }]);
  }
});

test('split Windows targets keep the architecture-free manifest and feed on the compatibility installer', async t => {
  const f = await fixture(t);
  const runtime = 'wx-webview2-109';
  const bytes = executable();
  const manifest = f.load('app/api/desktop/releases/route.ts');
  const updates = f.load('app/api/desktop/updates/[channel]/[target]/[filename]/route.ts');
  const check = async (query = '') => {
    const response = await manifest.GET(new Request('http://localhost/api/desktop/releases?channel=public' + query));
    assert.equal(response.status, 200);
    return (await response.json()).data.map((item: any) => [item.target, item.update.id]);
  };
  const feed = (target: string, query = '') => updates.GET(new Request('http://localhost/feed' + query), {
    params: Promise.resolve({ channel: 'public', target, filename: 'latest.yml' }),
  });
  async function publishNative(target: string, version: string) {
    const artifact = await f.lib.uploadDesktopArtifact(uploadRequest(bytes, target, 'public', version, bytes.length, runtime), 'admin');
    await f.lib.publishDesktopRelease(publish(artifact, { runtime }));
    return artifact;
  }

  const unified = await publishNative('windows', '2.0.0');
  assert.deepEqual(await check('&runtime=' + runtime + '&target=windows-x64'), [['windows', unified.id]]);
  assert.deepEqual(await check('&runtime=' + runtime + '&target=windows-arm64'), []);
  assert.equal((await feed('windows-x64', '?runtime=' + runtime)).status, 404);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 6.1', unified.version, runtime, 'windows-x64'), true);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', unified.version, runtime, 'windows-arm64'), false);

  const x64 = await publishNative('windows-x64', '2.1.0');
  const arm64 = await publishNative('windows-arm64', '2.2.0');
  assert.deepEqual(await check(), [['windows', unified.id]]);
  assert.deepEqual(await check('&runtime=' + runtime), [['windows', unified.id]]);
  assert.deepEqual(await check('&runtime=' + runtime + '&target=windows-x64'), [['windows-x64', x64.id]]);
  assert.deepEqual(await check('&runtime=' + runtime + '&target=windows-arm64'), [['windows-arm64', arm64.id]]);
  assert.equal((await feed('windows-arm64')).status, 404);
  assert.equal((await (await feed('windows')).json()).files[0].url, `/api/desktop/releases/files/${unified.id}.exe`);
  assert.equal((await (await feed('windows-arm64', '?runtime=' + runtime)).json()).files[0].url, `/api/desktop/releases/files/${arm64.id}.exe`);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', x64.version, runtime, 'windows-arm64'), false);
  assert.equal(await f.lib.isPublishedDesktopVersion('localhost', 'win32 10.0', arm64.version, runtime, 'windows-arm64'), true);
});
