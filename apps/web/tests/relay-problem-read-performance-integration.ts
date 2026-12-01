// Run with PERFORMANCE_TEST_DATABASE_URL pointing to an isolated local MySQL database.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkStore } from 'next/dist/server/app-render/work-async-storage.external';
import { PrismaClient } from '@prisma/client';

const qaUrl = process.env.PERFORMANCE_TEST_DATABASE_URL;
assert.ok(qaUrl);
const database = new URL(qaUrl);
assert.equal(database.protocol, 'mysql:');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/);

const db = new PrismaClient({ datasourceUrl: qaUrl, log: [{ level: 'query', emit: 'event' }] });
Object.assign(globalThis, { AsyncLocalStorage, prisma: db });
process.env.LIVE_RELAY_ENABLED = '1';
process.env.LIVE_RELAY_AUTH_SECRET = randomUUID();
const { createRelayTicket } = await import('../src/lib/live-relay-token');
const { authorizeRelayTicket, relayStreamForKey } = await import('../src/lib/live-relay');
const { relayConnectionAllowed } = await import('../src/lib/live-relay-connections');
const { generateLiveApiKey, liveApiKeyHash } = await import('../src/lib/live-api-key');
const { currentNativeProblem, nativeProblemReference, publicProblemConfig } = await import('../src/lib/native-problems');

const { NextRequest } = await import('next/server.js');
const { createRequestStoreForAPI } = await import('next/dist/server/async-storage/request-store.js');
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external.js');
const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external.js');
const { createSessionToken } = await import('../src/lib/auth');
const { GET: download } = await import('../src/app/api/problems/[id]/file/[...name]/route');

async function downloadSample(id: string, token: string) {
  const url = new URL('/api/problems/' + id + '/file/0.txt', 'http://localhost');
  const request = new NextRequest(url, { headers: { cookie: 'cwnupaa_proctor_session=' + token } });
  const store = createRequestStoreForAPI(request, url, { tags: [], expirationsByCacheKind: new Map() }, undefined, undefined, undefined);
  return workAsyncStorage.run({ route: url.pathname } as WorkStore, () => workUnitAsyncStorage.run(store, () =>
    download(request, { params: Promise.resolve({ id, name: ['0.txt'] }) })));
}

let statements: string[] = [];
db.$on('query', event => statements.push(event.query));
const marker = 'QA-' + randomUUID();
const keyId = marker, userId = marker;
const problemIds: number[] = [];

try {
  const secret = generateLiveApiKey();
  await db.liveApiKey.create({ data: { id: keyId, name: marker, keyHash: liveApiKeyHash(secret), keyPrefix: secret.slice(0, 13) } });
  await db.liveRelayStream.create({ data: { id: marker, name: marker } });
  await db.user.create({ data: { id: userId, username: marker, role: 'ADMIN' } });
  const ticket = createRelayTicket(marker, keyId, userId);
  const connection = { streamId: marker, keyId, adminId: userId, expiresAt: new Date(Date.now() + 120_000) };

  statements = [];
  for (let i = 0; i < 32; i++) {
    const stream = await db.liveRelayStream.findFirst({ where: { id: marker, enabled: true, archived: false }, select: { id: true } });
    const key = await db.liveApiKey.findUnique({ where: { id: keyId }, select: { enabled: true } });
    const user = await db.user.findUnique({ where: { id: userId }, select: { status: true, role: true } });
    assert.ok(key?.enabled && stream?.id === marker && user?.status === 'ACTIVE' && user.role === 'ADMIN');
  }
  const oldReads = statements.length;
  statements = [];
  for (let i = 0; i < 32; i++) assert.equal((await authorizeRelayTicket(marker, ticket)).keyId, keyId);
  assert.deepEqual([oldReads, statements.length], [96, 32]);
  assert.deepEqual(await relayStreamForKey(marker, secret), { id: marker, keyId });
  await assert.rejects(relayStreamForKey(marker.toLowerCase(), secret), { status: 404 });
  await assert.rejects(relayStreamForKey(marker.toLowerCase(), generateLiveApiKey()), { status: 401 });
  await db.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
  await assert.rejects(authorizeRelayTicket(marker, ticket), { status: 403, message: '管理授权已失效' });
  assert.equal(await relayConnectionAllowed(connection), false);
  const publicTicket = createRelayTicket(marker, keyId);
  assert.equal((await authorizeRelayTicket(marker, publicTicket)).keyId, keyId);
  for (const state of [{ enabled: false, archived: false }, { enabled: true, archived: true }]) {
    await db.liveRelayStream.update({ where: { id: marker }, data: state });
    await assert.rejects(authorizeRelayTicket(marker, publicTicket), { status: 403 });
    await assert.rejects(relayStreamForKey(marker, secret), { status: 404 });
  }
  await db.liveRelayStream.update({ where: { id: marker }, data: { enabled: true, archived: false } });
  await db.liveApiKey.update({ where: { id: keyId }, data: { enabled: false } });
  await assert.rejects(authorizeRelayTicket(marker, publicTicket), { status: 403 });
  await assert.rejects(relayStreamForKey(marker, secret), { status: 401 });
  statements = [];
  assert.equal(await relayConnectionAllowed({ ...connection, expiresAt: new Date(0) }), false);
  assert.equal(statements.length, 0);
  console.log('32 administrator relay authorizations: 96 -> 32 SQL reads; revoked credentials and exact stream IDs verified.');

  const bank = await db.nativeProblem.create({ data: { title: marker, tags: [] } });
  problemIds.push(bank.id);
  const config = { type: 'submit_answer', langs: ['cpp', 'pypy3'], subType: 'multi', filename: 'answer#.out',
    subtasks: [{ cases: Array.from({ length: 1024 }, (_, i) => ({ input: i + '.in', output: i + '.out' })) }] };
  const revision = await db.nativeProblemRevision.create({ data: {
    problemId: bank.id, content: 'x'.repeat(2 * 1024 * 1024), score: 100, config,
  }, select: { id: true } });
  await db.nativeProblem.update({ where: { id: bank.id }, data: { revisionId: revision.id } });
  await db.nativeProblemFile.createMany({ data: Array.from({ length: 200 }, (_, i) => ({
    revisionId: revision.id, scope: 'public', key: createHash('sha256').update(i + '.txt').digest('hex'), name: i + '.txt',
    size: 1, content: Buffer.from([i]),
  })) });
  const id = String(bank.id);
  statements = [];
  const old = await currentNativeProblem(id);
  assert.ok(old);
  const oldQueries = statements.length, oldBytes = Buffer.byteLength(JSON.stringify(old));
  assert.equal(old.revision.files.length, 200);
  statements = [];
  const attachment = await nativeProblemReference(id, 'attachment');
  assert.equal(attachment?.id, old.revision.id);
  assert(!statements.some(q => /NativeProblemFile|content|config/i.test(q)));
  const submission = await nativeProblemReference(id, 'submission');
  assert.equal(statements.length, 2);
  assert(!statements.some(q => /NativeProblemFile|content/i.test(q)));
  assert.deepEqual(publicProblemConfig(submission?.config), publicProblemConfig(config));
  console.log(JSON.stringify({ oldQueries, oldBytes, attachmentReadBytes: Buffer.byteLength(JSON.stringify(attachment)),
    submissionReadBytes: Buffer.byteLength(JSON.stringify(submission)), newQueries: 1 }));
  const ordinary = await db.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });
  assert.equal((await downloadSample(id, createSessionToken(ordinary))).status, 403);
  const admin = await db.user.update({ where: { id: userId }, data: { role: 'SUPER_ADMIN' } });
  const file = await downloadSample(id, createSessionToken(admin));
  assert.equal(file.status, 200);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), Uint8Array.of(0));
  const other = await db.nativeProblem.create({ data: { title: marker, tags: [] } });
  problemIds.push(other.id);
  assert.equal(await nativeProblemReference(String(other.id), 'attachment'), null);
  await db.nativeProblem.update({ where: { id: other.id }, data: { revisionId: '' } });
  assert.equal(await currentNativeProblem(String(other.id)), null);
  assert.equal(await nativeProblemReference(String(other.id), 'attachment'), null);
  const wrong = await db.nativeProblemRevision.create({ data: { problemId: other.id, score: 10, content: '', config: {} }, select: { id: true } });
  await db.nativeProblem.update({ where: { id: bank.id }, data: { revisionId: wrong.id } });
  await assert.rejects(nativeProblemReference(id, 'attachment'), /题库版本不存在/);
  await db.nativeProblem.update({ where: { id: bank.id }, data: { archivedAt: new Date() } });
  assert.equal(await nativeProblemReference(id, 'submission'), null);
  statements = [];
  assert.equal(await nativeProblemReference('nonnumeric', 'attachment'), null);
  assert.equal(statements.length, 0);
} finally {
  await db.nativeProblemFile.deleteMany({ where: { revision: { problemId: { in: problemIds } } } });
  await db.nativeProblemRevision.deleteMany({ where: { problemId: { in: problemIds } } });
  await db.nativeProblem.deleteMany({ where: { id: { in: problemIds } } });
  await db.liveRelayStream.deleteMany({ where: { id: marker } });
  await db.liveApiKey.deleteMany({ where: { id: keyId } });
  await db.user.deleteMany({ where: { id: userId } });
  await db.$disconnect();
}
