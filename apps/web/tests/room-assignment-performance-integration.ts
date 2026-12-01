// From apps/web, set PERFORMANCE_TEST_DATABASE_URL and run pnpm exec tsx tests/room-assignment-performance-integration.ts.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { WorkStore } from 'next/dist/server/app-render/work-async-storage.external';

const qaUrl = process.env.PERFORMANCE_TEST_DATABASE_URL;
assert.ok(qaUrl, 'Set PERFORMANCE_TEST_DATABASE_URL to a disposable local MySQL database');
const database = new URL(qaUrl);
assert.equal(database.protocol, 'mysql:');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/);
const db = new PrismaClient({ datasourceUrl: qaUrl, log: [{ emit: 'event', level: 'query' }] });
// Next initializes its request stores on first import. Use the signed cookie
// and the route's normal database-backed user and exam permission lookups.
Object.assign(globalThis, { AsyncLocalStorage, prisma: db });
const { NextRequest } = await import('next/server.js');
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external.js');
const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external.js');
const { createRequestStoreForAPI } = await import('next/dist/server/async-storage/request-store.js');
const { createSessionToken } = await import('../src/lib/auth');
const { POST: saveRoom } = await import('../src/app/api/exams/[id]/rooms/route');
const { POST: writePolicy, GET: readPolicy } = await import('../src/app/api/exams/[id]/login-restrictions/route');

const prefix = 'room-perf-' + randomUUID();
const examIds: string[] = [], userIds: string[] = [];
const queries: string[] = [];
let transactionStarted: (() => void) | undefined;
db.$on('query', event => {
  queries.push(event.query);
  if (/^(BEGIN|START TRANSACTION)$/i.test(event.query.trim())) transactionStarted?.();
});

async function createUser(name: string, role: User['role'] = 'ADMIN') {
  const user = await db.user.create({ data: { role, realName: name, username: prefix + name, numberId: prefix + name } });
  userIds.push(user.id);
  return user;
}

async function createExam() {
  const now = Date.now();
  const exam = await db.exam.create({ data: {
    examCode: String(randomInt(1_000_000_000, 10_000_000_000)), name: prefix, rules: '', contestType: 'TEAM',
    startAt: new Date(now), endAt: new Date(now + 7_200_000), latestStartAt: new Date(now + 3_600_000),
    durationMinutes: 120, platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: prefix,
  } });
  examIds.push(exam.id);
  return exam.id;
}

type RouteHandler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;

async function call(id: string, handler: RouteHandler, user: User | null, expectedStatus: number, body?: unknown) {
  const path = '/api/exams/' + id + (handler === saveRoom ? '/rooms' : '/login-restrictions');
  const url = new URL(path, 'http://localhost');
  const request = new NextRequest(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin: url.origin, 'content-type': 'application/json',
      ...(user && { cookie: 'cwnupaa_proctor_session=' + createSessionToken(user) }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const store = createRequestStoreForAPI(request, url, { tags: [], expirationsByCacheKind: new Map() }, undefined, undefined, undefined);
  const response = await workAsyncStorage.run({ route: path } as WorkStore, () =>
    workUnitAsyncStorage.run(store, () => handler(request, { params: Promise.resolve({ id }) })));
  const payload = await response.json();
  assert.equal(response.status, expectedStatus, payload.message ?? path);
  return payload.data;
}

try {
  const administrator = await createUser('super', 'SUPER_ADMIN');
  const manager = await createUser('manager'), proctor = await createUser('proctor'), outsider = await createUser('outsider');
  const id = await createExam(), foreignExam = await createExam();
  await db.examAdministrator.create({ data: { examId: id, userId: manager.id } });
  const roster = Array.from({ length: 500 }, (_, index) => ({
    id: prefix + index, examId: id, examNumber: String(index), teamName: 'T' + Math.floor(index / 2),
    password: 'fixture', seatNo: String(index), loginIp: '192.0.2.1', loginIpBoundAt: new Date(),
  }));
  await db.candidate.createMany({ data: roster });
  const foreignCandidate = await db.candidate.create({ data: { ...roster[0], id: prefix + 'foreign', examId: foreignExam } });
  const foreignRoom = await db.examRoom.create({ data: { name: 'foreign', examId: foreignExam } });
  await db.examRoomCandidate.create({ data: { roomId: foreignRoom.id, candidateId: foreignCandidate.id } });

  await call(id, saveRoom, null, 401, { name: 'unauthenticated' });
  await call(id, saveRoom, outsider, 403, { name: 'unauthorized' });
  queries.length = 0;
  const large = await call(id, saveRoom, administrator, 201, {
    name: 'large', candidateExamNumbers: roster.filter((_, index) => index % 2 === 0).map(row => row.examNumber),
    proctorNumberIds: [proctor.numberId, proctor.realName + '+' + proctor.numberId],
  });
  assert.equal(queries.filter(sql => /INSERT INTO .*ExamRoomCandidate/.test(sql)).length, 1);
  assert.equal(queries.filter(sql => /INSERT INTO .*ExamRoomProctor/.test(sql)).length, 1);
  assert.equal(large.candidates.length, 500, 'assigning one member brings the whole team');
  assert.equal(large.proctors.length, 1, 'aliases for the same proctor must be deduplicated');
  for (const field of ['password', 'loginIp', 'loginIpBoundAt', 'loginIpReleasedAt']) {
    assert.equal(field in large.candidates[0].candidate, false);
  }
  const small = await call(id, saveRoom, manager, 201, { name: 'small', candidateExamNumbers: ['0', '0'] });
  assert.equal(small.candidates.length, 2);
  const largeRoomCount = () => db.examRoomCandidate.count({ where: { roomId: large.id } });
  assert.equal(await largeRoomCount(), 498);
  await call(id, saveRoom, manager, 400, {
    rooms: [{ id: large.id, name: 'changed' }, { name: 'invalid', candidateExamNumbers: ['missing'] }],
  });
  assert.equal(await largeRoomCount(), 498, 'an error in the second room must roll back the first');
  assert.equal((await db.examRoom.findUniqueOrThrow({ where: { id: large.id } })).name, 'large');
  assert.equal(await db.examRoomCandidate.count({ where: { roomId: foreignRoom.id, candidateId: foreignCandidate.id } }), 1);

  await db.examRoom.createMany({ data: Array.from({ length: 78 }, (_, index) => ({ examId: id, name: 'extra-' + index })) });
  await call(id, writePolicy, manager, 200, { action: 'set-room', roomId: large.id, enabled: true });
  await call(id, writePolicy, manager, 404, { action: 'set-room', roomId: foreignRoom.id, enabled: true });
  await call(id, writePolicy, proctor, 403, { action: 'toggle', enabled: false });
  await call(id, readPolicy, outsider, 403);
  for (const enabled of [false, true]) {
    queries.length = 0;
    await call(id, writePolicy, manager, 200, { action: 'toggle', enabled });
    assert.equal(queries.filter(sql => /INSERT INTO SystemSetting/.test(sql)).length, 1);
    const overrides = await db.systemSetting.findMany({ where: { key: { startsWith: 'room-login-ip:' + id + ':' } } });
    assert.equal(overrides.length, 80);
    assert.ok(overrides.every(row => (row.value as { enabled: boolean }).enabled === enabled));
    assert.equal(await db.systemSetting.count({ where: { key: 'room-login-ip:' + foreignExam + ':' + foreignRoom.id } }), 0);
    const policy = await call(id, readPolicy, proctor, 200);
    assert.equal(policy.canManage, false);
    assert.deepEqual(policy.rooms.map((room: { id: string }) => room.id), [large.id]);
  }

  // The ordinary exam administrator can release both rooms. A proctor may
  // release only their assigned room, including when a request mixes rooms.
  const release = (user: User, status: number, ...candidateIds: string[]) =>
    call(id, writePolicy, user, status, { action: 'release', candidateIds });
  const storedIp = async (candidateId: string) =>
    (await db.candidate.findUniqueOrThrow({ where: { id: candidateId }, select: { loginIp: true } })).loginIp;
  const outside = roster[0].id, inside = roster[2].id;
  await release(proctor, 403, inside, outside);
  assert.equal(await storedIp(inside), '192.0.2.1', 'mixed-scope release must roll back the allowed update');
  assert.equal(await storedIp(outside), '192.0.2.1');
  await release(outsider, 403, inside);
  assert.equal((await release(proctor, 200, inside)).released, 1);
  assert.equal(await storedIp(inside), null);
  await release(manager, 400, outside, foreignCandidate.id);
  assert.equal(await storedIp(outside), '192.0.2.1');
  assert.equal(await storedIp(foreignCandidate.id), '192.0.2.1');
  assert.equal((await release(manager, 200, outside, roster[3].id)).released, 2);
  assert.equal(await storedIp(outside), null);
  assert.equal(await storedIp(roster[3].id), null);

  // Hold the candidate lock while another request passes the preflight check.
  // Its transaction starts with the administrator assignment still visible.
  // Once the lock is released, the UPDATE must use the new room-only scope.
  await db.examRoomProctor.create({ data: { roomId: large.id, userId: manager.id } });
  const lockedCandidate = roster[1].id;
  let queuedRelease: ReturnType<typeof release> | undefined;
  try {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Candidate WHERE id = ${lockedCandidate} FOR UPDATE`;
      await tx.examAdministrator.delete({ where: { examId_userId: { examId: id, userId: manager.id } } });
      const started = new Promise<void>(resolve => { transactionStarted = resolve; });
      queuedRelease = release(manager, 403, lockedCandidate);
      // An early rejection should fail the test immediately. A successful
      // preflight reaches BEGIN before the lock-holding transaction commits.
      const earlyResponse = queuedRelease.then(() => { throw new Error('Release returned before waiting for the candidate lock'); });
      const timeout = AbortSignal.timeout(5000);
      const deadline = new Promise<never>((_, reject) =>
        timeout.addEventListener('abort', () => reject(new Error('Release did not enter the transaction')), { once: true }));
      await Promise.race([started, earlyResponse, deadline]);
    }, { timeout: 10_000 });
  } finally {
    transactionStarted = undefined;
    await queuedRelease;
  }
  assert.equal(await storedIp(lockedCandidate), '192.0.2.1');
  assert.equal((await release(manager, 200, roster[4].id)).released, 1, 'remaining proctor permission applies in their own room');

  console.log('Passed: 500 candidates and a deduplicated proctor in one INSERT per table; 80 room policies in one write per toggle; authenticated scopes and atomic rollback.');
} finally {
  for (const examId of examIds) {
    await db.systemSetting.deleteMany({ where: { key: { startsWith: 'room-login-ip:' + examId + ':' } } });
  }
  await db.exam.deleteMany({ where: { id: { in: examIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  await db.$disconnect();
}
