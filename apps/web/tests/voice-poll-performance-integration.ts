import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const database = new URL(process.env.PERFORMANCE_TEST_DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/);
const db = new PrismaClient({ datasourceUrl: database.href, log: [{ level: 'query', emit: 'event' }] });
(globalThis as typeof globalThis & { prisma?: PrismaClient }).prisma = db;
const { GET } = await import('../src/app/api/client/voice/route');
const { createClientSessionToken } = await import('../src/lib/client-auth');
const mobile = createClientSessionToken(), desktop = createClientSessionToken();
const marker = `voice-poll-${randomUUID()}`;
let examId = '', statements = 0;
let finishFence: (() => void) | undefined;
db.$on('query', event => {
  if (event.query.includes('voice_poll_query_fence')) finishFence?.();
  else statements++;
});
async function drainQueryEvents() {
  const observed = new Promise<void>(resolve => { finishFence = resolve; });
  await db.$queryRaw`SELECT 1 AS voice_poll_query_fence`;
  await observed;
  finishFence = undefined;
}
async function poll(id: string, token: string, after?: string) {
  const url = new URL('http://localhost/api/client/voice');
  url.searchParams.set('sessionId', id);
  if (after) url.searchParams.set('after', after);
  await drainQueryEvents();
  statements = 0;
  const response = await GET(new Request(url, { headers: { authorization: `Bearer ${token}` } }));
  await drainQueryEvents();
  return { status: response.status, body: await response.json(), statements };
}

try {
  const now = Date.now();
  const exam = await db.exam.create({ data: {
    examCode: String(randomInt(1_000_000_000, 10_000_000_000)), name: marker, startAt: new Date(now - 60_000),
    latestStartAt: new Date(now + 3_600_000), endAt: new Date(now + 7_200_000), durationMinutes: 120,
    platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: marker, contestType: 'INDIVIDUAL', rules: '',
  } });
  examId = exam.id;
  const candidate = await db.candidate.create({ data: { examId, examNumber: marker, password: marker, seatNo: 'QA' } });
  const session = await db.clientSession.create({ data: {
    examId, candidateId: candidate.id, desktopDeviceId: marker, desktopTokenHash: desktop.tokenHash, miniProgramTokenHash: mobile.tokenHash,
  } });
  const empty = await poll(session.id, mobile.token);
  assert.deepEqual(empty, { status: 200, body: { ok: true, data: [] }, statements: 1 });
  assert.equal((await poll(marker, mobile.token)).status, 404);

  const rows = Array.from({ length: 22 }, (_, index) => ({
    id: `${marker}-${index}`, examId, candidateId: candidate.id, sessionId: session.id, sender: 'ADMIN' as const,
    objectPath: `https://example.invalid/voice-${index}`, createdAt: new Date(now + index), durationMs: 800,
  }));
  await db.voiceMessage.createMany({ data: [
    ...rows, { ...rows[0], id: marker + '-phone', sender: 'MINIPROGRAM' },
    { ...rows[0], id: marker + '-other-session', sessionId: marker + '-other' },
  ] });
  const first = await poll(session.id, mobile.token);
  const expected = await db.voiceMessage.findMany({ where: { sessionId: session.id, sender: 'ADMIN' }, orderBy: { createdAt: 'asc' } });
  assert.equal(first.statements, 2);
  assert.deepEqual(first.body.data, JSON.parse(JSON.stringify(expected.slice(0, 20))));
  const next = await poll(session.id, mobile.token, rows[19].createdAt.toISOString());
  assert.deepEqual(next.body.data, JSON.parse(JSON.stringify(expected.slice(20))));
  const pastEnd = await poll(session.id, mobile.token, rows.at(-1)!.createdAt.toISOString());
  assert.deepEqual(pastEnd, empty);
  assert.equal((await poll(session.id, desktop.token)).status, 401);
  assert.equal((await poll(session.id, desktop.token, 'invalid')).status, 401);
  assert.equal((await poll(session.id, mobile.token, 'invalid')).status, 500);

  const replacement = createClientSessionToken();
  await db.clientSession.update({ where: { id: session.id }, data: { miniProgramTokenHash: replacement.tokenHash } });
  assert.equal((await poll(session.id, mobile.token)).status, 401);
  assert.equal((await poll(session.id, replacement.token)).status, 200);
  await db.clientSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  const revoked = await poll(session.id, replacement.token);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.statements, 1, 'unauthorized requests do not fetch message payloads');
  console.log('PASS: idle phone voice polls use one query, messages use two; sender, session, pagination, token rotation and revocation verified.');
} finally {
  if (examId) {
    await db.voiceMessage.deleteMany({ where: { examId } });
    await db.exam.deleteMany({ where: { id: examId } });
  }
  await db.$disconnect();
}
