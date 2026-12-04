// Run against a local production build and a disposable, empty QA database.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
import { createSessionToken } from '../src/lib/auth';
import { createPairSecret } from '../src/lib/pairing-security';
import { createClientSessionToken } from '../src/lib/client-auth';

const database = new URL(process.env.PERFORMANCE_TEST_DATABASE_URL || '');
const base = new URL(process.env.PERFORMANCE_TEST_BASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.equal(database.pathname, '/proctor_capacity_qa');
assert.equal(base.hostname, '127.0.0.1');
assert.equal(base.protocol, 'http:');
const db = new PrismaClient({ datasourceUrl: database.href });
const marker = 'capacity-' + randomUUID();
const fixture = Array.from({ length: 200 }, (_, i) => ({
  id: marker + '-' + i, desktop: createClientSessionToken(), mobile: createClientSessionToken(),
}));
type Sample = { label: string; ms: number; status: number };
let samples: Sample[] = [];
const subscriptions: Array<{ stop: AbortController; reader: ReadableStreamDefaultReader<Uint8Array> }> = [];
async function staggeredPolls(rounds: number, interval: number, poll: (i: number) => Promise<unknown>) {
  const began = performance.now();
  for (let round = 0; round < rounds; round++) {
    await Promise.all(fixture.map(async (_, i) => {
      await delay(Math.max(0, began + round * interval + i * interval / fixture.length - performance.now()));
      await poll(i);
    }));
  }
}
let examId = '', userId = '', problemId: number | undefined;
async function measure(label: string, path: string, headers: Record<string, string>, body?: object) {
  const start = performance.now();
  const response = await fetch(new URL(path, base), { method: body ? 'POST' : 'GET', redirect: 'error',
    headers: { ...headers, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(25_000) });
  const result = await response.json();
  samples.push({ label, ms: performance.now() - start, status: response.status });
  if (response.ok) {
    assert.equal(result.ok, true);
    if (label === 'leaderboard') assert.equal(result.data.rows.length, fixture.length);
  }
  return response.status;
}
function report(phase: string) {
  for (const label of new Set(samples.map(sample => sample.label))) {
    const group = samples.filter(sample => sample.label === label).sort((a, b) => a.ms - b.ms);
    const statuses: Record<number, number> = {};
    for (const { status } of group) statuses[status] = (statuses[status] || 0) + 1;
    console.log(JSON.stringify({ phase, label, statuses, p95Ms: Math.round(group[Math.ceil(group.length * .95) - 1].ms),
      maxMs: Math.round(group.at(-1)!.ms) }));
  }
  const failed = samples.filter(sample => sample.status !== (['login', 'submit'].includes(sample.label) ? 201 : 200)).length;
  samples = [];
  return failed;
}
try {
  const owner = await db.user.create({ data: { username: marker, role: 'ADMIN' } });
  userId = owner.id;
  const now = new Date(), startAt = new Date(+now - 180_000);
  const native = await db.nativeProblem.create({ data: { pid: marker, title: marker, tags: [],
    revisions: { create: { content: marker, config: {}, score: 100 } } }, include: { revisions: true } });
  problemId = native.id;
  const exam = await db.exam.create({ data: {
    name: marker, examCode: String(randomInt(1_000_000_000, 10_000_000_000)), startAt,
    latestStartAt: new Date(+now + 1_800_000), endAt: new Date(+now + 3_600_000), durationMinutes: 60, published: true, platform: 'HYDRO',
    platformBaseUrl: 'http://127.0.0.1', platformContestId: 'local', contestType: 'INDIVIDUAL', contestRule: 'XCPC',
    rules: '', saveIncidentRecording: false, administrators: { create: { userId } },
    problems: { create: Array.from({ length: 6 }, (_, i) => ({ title: String.fromCharCode(65 + i), order: i, hydroProblemId: String(i + 1), content: '', ...(i === 5 ? { problemType: 'objective', nativeRevisionId: native.revisions[0].id } : {}) })) },
    rooms: { create: { name: marker, loginMode: 'CREDENTIALS', loginReviewMode: 'AUTO', requireSecondCamera: false } },
  }, include: { problems: { orderBy: { order: 'asc' } }, rooms: true } });
  examId = exam.id;
  await db.candidate.createMany({ data: fixture.map(({ id }, i) => ({ id, examId, examNumber: String(i + 1), seatNo: String(i + 1),
    password: marker, name: marker, status: 'ONLINE_NORMAL', startedAt: startAt })) });
  await db.examRoomCandidate.createMany({ data: fixture.map(person => ({ roomId: exam.rooms[0].id, candidateId: person.id })) });
  await db.contestSubmission.createMany({ data: fixture.flatMap(({ id }, i) => exam.problems.map((problem, j) => ({
    examId, candidateId: id, problemId: problem.id, candidateExamNumber: String(i + 1), actorKey: id,
    lang: 'cpp', code: 'int main() {}', status: 1, score: 100, judgeAt: now, createdAt: new Date(+startAt + 1000 * (1 + j)),
  }))) });
  await db.clientSession.createMany({ data: fixture.map(({ id, desktop, mobile }) => ({
    id, examId, candidateId: id, status: 'IN_EXAM', startedAt: startAt, approvedAt: startAt,
    desktopTokenHash: desktop.tokenHash, miniProgramTokenHash: mobile.tokenHash, desktopDeviceId: id, miniProgramDeviceId: id,
    lastDesktopSeenAt: now, lastMiniProgramSeenAt: now,
  })) });
  const admin = { cookie: 'cwnupaa_proctor_session=' + createSessionToken(owner), origin: base.origin };
  const prefix = '/api/exams/' + examId;
  for (const path of ['/api/client/heartbeat', '/api/client/contest/leaderboard', '/api/client/qa', '/api/client/qa/events']) {
    const preflight = await fetch(new URL(path, base), { method: 'OPTIONS',
      headers: { origin: 'https://candidate.invalid', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /x-proctor-session-token/);
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /PUT/);
  }
  const auth = (token: string) => ({ authorization: 'Bearer ' + token, origin: base.origin });
  const heart = (person: typeof fixture[number], mobile: boolean) => measure('heartbeat', '/api/client/heartbeat',
    auth(mobile ? person.mobile.token : person.desktop.token), { sessionId: person.id, deviceId: person.id, side: mobile ? 'MINIPROGRAM' : 'DESKTOP',
      capture: { screenOk: true, desktopCameraOk: true, mobileCameraOk: true } });
  const ranking = (person: typeof fixture[number]) => measure('leaderboard', '/api/client/contest/leaderboard', auth(person.desktop.token), { sessionId: person.id });
  const monitor = () => measure('monitor', prefix + '/state?alertSummary=1', admin);
  const pending = () => measure('alerts', prefix + '/monitor-alerts', admin);
  assert.deepEqual(await Promise.all([heart(fixture[0], false), ranking(fixture[0]), monitor(), pending()]), [200, 200, 200, 200]);
  samples = [];
  const alertId = marker + '-alert';
  await db.alert.create({ data: { id: alertId, examId, candidateId: fixture[0].id, sessionId: fixture[0].id,
    type: 'PROCESS_POLICY', message: marker } });
  let errors = 0;
  // A whole room reconnects and opens the board at the same instant.
  await Promise.all([...fixture.flatMap(person => [heart(person, false), heart(person, true), ranking(person)]), monitor(), pending(),
    measure('acknowledge', prefix + '/monitor-alerts', admin, { candidateId: fixture[0].id, ids: [alertId] })]);
  errors += report('burst');
  await Promise.all([...fixture.flatMap(person => [heart(person, false), heart(person, true), ranking(person)]), monitor(), pending()]);
  errors += report('warm-burst');
  // Open a persistent Q&A stream per candidate, like the browser exam page.
  await Promise.all(fixture.map(async person => {
    const stop = new AbortController();
    const connectTimeout = setTimeout(() => stop.abort(), 15_000);
    const response = await fetch(new URL('/api/client/qa/events?sessionId=' + person.id, base), {
      headers: auth(person.desktop.token), signal: stop.signal,
    }).finally(() => clearTimeout(connectTimeout));
    if (response.status !== 200 || !response.body) {
      await response.arrayBuffer();
      errors++;
      return;
    }
    subscriptions.push({ stop, reader: response.body.getReader() });
  }));
  const notice = await db.examAnnouncement.create({ data: { examId, content: marker + '-broadcast' } });
  const deliveryStart = performance.now();
  await Promise.all(subscriptions.map(async ({ reader, stop }) => {
    const decoder = new TextDecoder();
    const timer = setTimeout(() => stop.abort(), 12_000);
    try {
      let received = '';
      while (!received.includes(notice.id)) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'announcement stream closed before broadcast');
        received += decoder.decode(chunk.value, { stream: true });
      }
    } finally { clearTimeout(timer); }
  }));
  console.log(JSON.stringify({ phase: 'announcements', connected: subscriptions.length, intended: fixture.length,
    deliveryMs: Math.round(performance.now() - deliveryStart) }));
  const clientRead = (label: string, path: string, i: number, phone = false) => {
    const person = fixture[i];
    return measure(label, '/api/client/' + path + '?sessionId=' + person.id, auth(phone ? person.mobile.token : person.desktop.token));
  };
  // Current browser timers: two heartbeats and contest status every five seconds,
  // mobile voice every three seconds, and Q&A every thirty seconds when SSE is live.
  await Promise.all([
    staggeredPolls(12, 5000, i => Promise.all([heart(fixture[i], false), heart(fixture[i], true), clientRead('contest-state', 'contest/state', i)])),
    staggeredPolls(20, 3000, i => clientRead('voice', 'voice', i, true)),
    staggeredPolls(2, 30_000, i => clientRead('qa', 'qa', i)),
    (async () => { for (let i = 0; i < 12; i++) { await Promise.all([monitor(), pending(), delay(5000)]); } })(),
  ]);
  errors += report('steady');
  for (const { stop } of subscriptions) stop.abort();
  assert.ok((await db.alert.findUniqueOrThrow({ where: { id: alertId } })).acknowledgedAt);
  assert.equal(await db.clientSession.count({ where: { examId, status: 'IN_EXAM', lastDesktopSeenAt: { gt: now }, lastMiniProgramSeenAt: { gt: now } } }), 200);
  await Promise.all(fixture.map(person => measure('open-exam', '/api/client/contest?sessionId=' + person.id, auth(person.desktop.token))));
  errors += report('open-exam');
  await Promise.all(fixture.map(person => measure('submit', '/api/client/contest/submit', auth(person.desktop.token), {
    sessionId: person.id, pid: 6, lang: '_', code: 'A',
  })));
  errors += report('submit');
  const submitted = await db.contestSubmission.findMany({ where: { examId, problemId: exam.problems[5].id, deferredJudge: true }, select: { candidateId: true } });
  assert.equal(new Set(submitted.map(item => item.candidateId)).size, submitted.length);
  // Automatic approval must survive the initial credential-login burst and retain its audit record.
  const entrants = fixture.map(({ id }, i) => ({ id: id + '-enter', examId, examNumber: String(201 + i),
    seatNo: String(201 + i), name: marker, password: marker }));
  await db.candidate.createMany({ data: entrants });
  await db.examRoomCandidate.createMany({ data: entrants.map(person => ({ roomId: exam.rooms[0].id, candidateId: person.id })) });
  const firstCode = randomInt(100_000, 999_800);
  const pairings = entrants.map((person, i) => ({ pairCode: String(firstCode + i), desktopDeviceId: person.id, desktopLoginIp: '192.0.2.' + (i + 1),
    screenOk: true, pollTokenHash: createPairSecret('POLL').hash, expiresAt: new Date(Date.now() + 300_000) }));
  await db.pairingSession.createMany({ data: pairings });
  await Promise.all(pairings.map((pair, i) => measure('login', '/api/client/credential-login', { 'x-forwarded-for': pair.desktopLoginIp }, {
    pairCode: pair.pairCode, examCode: exam.examCode, examNumber: entrants[i].examNumber, name: marker, password: marker,
  })));
  errors += report('login');
  assert.equal(await db.loginRequest.count({ where: { examId, status: 'APPROVED', reviewMode: 'AUTO', reviewedAt: { not: null } } }), 200);
  assert.equal(submitted.length, 200);
  assert.equal(errors, 0, 'every admitted candidate and monitor request should succeed');
} finally {
  for (const { stop } of subscriptions) stop.abort();
  await db.pairingSession.deleteMany({ where: { desktopDeviceId: { startsWith: marker + '-' } } });
  if (examId) await db.exam.delete({ where: { id: examId } });
  if (problemId !== undefined) {
    await db.nativeProblemRevision.deleteMany({ where: { problemId } });
    await db.nativeProblem.delete({ where: { id: problemId } });
  }
  if (userId) await db.user.delete({ where: { id: userId } });
  await db.$disconnect();
}
