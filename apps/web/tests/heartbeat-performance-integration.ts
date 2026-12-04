// Requires a disposable local database; never reads the application's .env URL.
// PERFORMANCE_TEST_DATABASE_URL=mysql://.../proctor_concurrency_qa tsx tests/heartbeat-performance-integration.ts
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';

if (!process.env.PERFORMANCE_TEST_DATABASE_URL) throw new Error('Set PERFORMANCE_TEST_DATABASE_URL to a disposable test database');
const database = new URL(process.env.PERFORMANCE_TEST_DATABASE_URL);
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/, 'requires an isolated QA database');
const db = new PrismaClient({ datasourceUrl: database.href, log: [{ level: 'query', emit: 'event' }] });
(globalThis as typeof globalThis & { prisma?: PrismaClient }).prisma = db;
const { POST: heartbeat } = await import('../src/app/api/client/heartbeat/route');
const { hashClientSessionToken, publicClientSession } = await import('../src/lib/client-auth');
const { latestOjLoginRetryId } = await import('../src/lib/oj-login-admission');
const { POST: ojCookie } = await import('../src/app/api/client/oj-cookie/route');
const { withSessionWrite } = await import('../src/lib/session-write');
const prefix = `heartbeat-perf-${randomUUID()}`;
const token = randomUUID(), tokenHash = hashClientSessionToken(token);
const baseline = `usb-v5:${'a'.repeat(64)}`;
const candidateCount = Number(process.env.PERFORMANCE_TEST_CANDIDATES || 300);
assert.ok([100, 200, 300].includes(candidateCount), 'candidate count must be an explicit 100/200/300 QA scenario');
let examId = '', otherExamId = '', queries: string[] = [];
let flush: (() => void) | undefined;
db.$on('query', event => {
  if (event.query.includes('heartbeat_query_fence')) flush?.();
  else queries.push(event.query);
});
// Prisma emits query events asynchronously. Wait for one subsequent statement
// before resetting or inspecting the window, so the last COMMIT is counted.
async function flushQueryEvents() {
  const observed = new Promise<void>(resolve => { flush = resolve; });
  await db.$queryRaw`SELECT 1 AS heartbeat_query_fence`;
  await observed;
  flush = undefined;
}
const request = (id: string, side: 'DESKTOP' | 'MINIPROGRAM' = 'DESKTOP', system: Record<string, unknown> = { peripheralScanOk: true, peripheralsFingerprint: baseline }) => new Request('http://localhost/api/client/heartbeat', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ sessionId: id, deviceId: id, side, capture: { screenOk: true, desktopCameraOk: true, mobileCameraOk: true }, system }),
});

try {
  const now = new Date(), startedAt = new Date(now.getTime() - 60_000);
  const examData = {
    examCode: String(randomInt(1_000_000_000, 10_000_000_000)), name: prefix,
    startAt: startedAt, latestStartAt: new Date(now.getTime() + 3_600_000), endAt: new Date(now.getTime() + 7_200_000),
    durationMinutes: 120, platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: prefix,
    contestType: 'INDIVIDUAL', rules: 'Disposable heartbeat concurrency fixture',
    requireMiniProgram: true, requireFrontCamera: true, saveIncidentRecording: false,
  } satisfies Prisma.ExamCreateInput;
  const exam = await db.exam.create({ data: examData });
  examId = exam.id;
  const candidates = Array.from({ length: candidateCount }, (_, index) => ({
    id: `${prefix}-${index}`, examId, examNumber: `${prefix}-${index}`, password: prefix,
    seatNo: String(index), startedAt, status: 'ONLINE_NORMAL' as const,
  }));
  await db.candidate.createMany({ data: candidates });
  const sessions = candidates.map(candidate => ({
    id: `${candidate.id}-session`, examId, candidateId: candidate.id, status: 'IN_EXAM' as const,
    desktopDeviceId: `${candidate.id}-session`, miniProgramDeviceId: `${candidate.id}-session`,
    desktopTokenHash: tokenHash, miniProgramTokenHash: tokenHash, approvedAt: startedAt, startedAt,
    lastDesktopSeenAt: now, lastMiniProgramSeenAt: now,
    peripheralsBaselineFingerprint: baseline, lastPeripheralsFingerprint: baseline,
  }));
  await db.clientSession.createMany({ data: sessions });

  // Raw MySQL lock reads must match the entire generated Prisma model, including
  // mapped column names, booleans, JSON and dates, before any response filtering.
  const populatedSession = await db.clientSession.update({ where: { id: sessions[0].id }, data: {
    isHistoricalCopy: true, lockdown: true, liveMediaRechecked: true, monitoringAlertState: { sample: ['ok', 1] },
  } });
  const locked = await withSessionWrite(populatedSession.id, async (_tx, session) => session, { includeSession: true });
  assert.deepEqual(locked, populatedSession);
  await db.clientSession.update({ where: { id: populatedSession.id }, data: {
    isHistoricalCopy: false, lockdown: false, liveMediaRechecked: false, monitoringAlertState: {},
  } });
  assert.equal((await heartbeat(request(prefix + '-missing'))).status, 404);

  // Read the persisted row after the response to verify that omitting the
  // redundant SQL read preserves every public scalar, including timestamps.
  await flushQueryEvents();
  queries = [];
  const warm = await heartbeat(request(sessions[0].id));
  assert.equal(warm.status, 200, await warm.clone().text());
  const warmData = (await warm.json()).data;
  await flushQueryEvents();
  const singleHeartbeatQueries = queries.length;
  assert.equal(queries.filter(q => /SELECT[^]*FROM (?:`[^`]+`\.)?`?ClientSession`? /i.test(q)).length, 1,
    'healthy heartbeat reads the session once in the locking query');
  const row = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  const { effectiveEndAt: _effectiveEndAt, ...returnedRow } = warmData.session;
  assert.deepEqual(returnedRow, JSON.parse(JSON.stringify(publicClientSession(row))));
  for (const forbidden of ['candidate', 'exam', 'desktopTokenHash', 'miniProgramTokenHash', 'monitoringAlertState']) {
    assert.equal(forbidden in returnedRow, false);
  }

  // Compare MySQL's actual query count for the old returned-row mutation and
  // the write-only mutation while using the same session write lock.
  const mutationCounts = {} as Record<string, number>;
  for (const mode of ['returnedRow', 'writeOnly']) {
    await flushQueryEvents();
    queries = [];
    await withSessionWrite(sessions[0].id, async tx => {
      const args = { where: { id: sessions[0].id }, data: { lastDesktopSeenAt: new Date() } };
      if (mode === 'returnedRow') await tx.clientSession.update(args);
      else await tx.clientSession.updateMany(args);
    });
    await flushQueryEvents();
    mutationCounts[mode] = queries.length;
  }
  assert.ok(mutationCounts.writeOnly < mutationCounts.returnedRow);

  await flushQueryEvents();
  queries = [];
  const began = performance.now();
  const latencies = await Promise.all(sessions.flatMap(session => (['DESKTOP', 'MINIPROGRAM'] as const).map(async side => {
    const start = performance.now();
    const response = await heartbeat(request(session.id, side));
    assert.equal(response.status, 200, await response.clone().text());
    const data = (await response.json()).data;
    assert.equal(data.session.status, 'IN_EXAM');
    assert.equal(data.alertsCreated, 0);
    return performance.now() - start;
  })));
  const durationMs = Math.round(performance.now() - began);
  await flushQueryEvents();
  const loadQueries = queries.length;
  assert.equal(loadQueries, singleHeartbeatQueries * latencies.length);
  latencies.sort((a, b) => a - b);
  assert.equal(await db.alert.count({ where: { examId } }), 0);
  assert.equal(await db.clientSession.count({ where: { examId, lastDesktopSeenAt: { gt: now }, lastMiniProgramSeenAt: { gt: now }, status: 'IN_EXAM' } }), sessions.length);
  console.log(JSON.stringify({ scenario: `${candidateCount} candidates / ${candidateCount * 2} simultaneous desktop and phone heartbeats`,
    connectionLimit: database.searchParams.get('connection_limit'), durationMs,
    p95Ms: Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1]),
    requestsPerSecond: Math.round(latencies.length * 1000 / durationMs),
    totalQueries: loadQueries, singleHeartbeatQueries, mutationQueries: mutationCounts,
  }));

  // Browser policy, room overrides and proctor login requests must take effect
  // on the next heartbeat, even if hundreds of requests share the same exam.
  const browserPolicy = { allowedExternalUrls: ['https://example.org/'], blockedUrls: [] };
  await db.exam.update({ where: { id: examId }, data: { platform: 'HYDRO_BROWSER', browserPolicy } });
  const room = await db.examRoom.create({ data: { examId, name: prefix, requireFrontCamera: false, requireSecondCamera: false,
    candidates: { create: { candidateId: candidates[0].id } } } });
  const otherExam = await db.exam.create({ data: { ...examData, examCode: String(randomInt(1_000_000_000, 10_000_000_000)) } });
  otherExamId = otherExam.id;
  const ticketBase = { examId, candidateId: candidates[0].id, sessionId: sessions[0].id, createdAt: startedAt };
  const ticketId = `${prefix}-ticket-b`;
  await db.oJLoginTicket.createMany({ data: [
    { ...ticketBase, id: `${prefix}-ticket-a`, status: 'ISSUED' },
    { ...ticketBase, id: ticketId, status: 'ISSUED' },
    { ...ticketBase, id: `${prefix}-ticket-c`, status: 'EXPIRED', createdAt: now },
    // Individually valid foreign keys can still describe mismatched ownership.
    { ...ticketBase, id: `${prefix}-other-exam`, examId: otherExamId, status: 'ISSUED', createdAt: now },
    { ...ticketBase, id: `${prefix}-other-candidate`, candidateId: candidates[1].id, status: 'ISSUED', createdAt: now },
  ] });
  assert.equal(await latestOjLoginRetryId(sessions[0]), ticketId);
  for (const side of ['DESKTOP', 'MINIPROGRAM'] as const) {
    await flushQueryEvents();
    queries = [];
    const response = await heartbeat(request(sessions[0].id, side));
    assert.equal(response.status, 200);
    const { examTiming, requirements, ojLoginRetryId } = (await response.json()).data;
    assert.equal(requirements.requireFrontCamera, false);
    assert.equal(requirements.requireSecondCamera, false);
    assert.equal(ojLoginRetryId, side === 'DESKTOP' ? ticketId : null);
    if (side === 'DESKTOP') {
      assert.deepEqual(examTiming.browserPolicy, browserPolicy);
      assert.equal(examTiming.platformContestId, prefix);
    } else {
      assert.equal('browserPolicy' in examTiming, false);
    }
    await flushQueryEvents();
    assert.equal(queries.length, singleHeartbeatQueries, 'browser heartbeats use the same number of SQL calls');
    assert.equal(queries.some(query => query.includes('OJLoginTicket')), side === 'DESKTOP');
  }
  await db.examRoom.update({ where: { id: room.id }, data: { requireSecondCamera: true } });
  await db.oJLoginTicket.update({ where: { id: ticketId }, data: { status: 'EXPIRED' } });
  const updated = await heartbeat(request(sessions[0].id));
  const updatedData = (await updated.json()).data;
  assert.equal(updatedData.requirements.requireSecondCamera, true);
  assert.equal(updatedData.ojLoginRetryId, `${prefix}-ticket-a`);
  let queuedHeartbeat!: Promise<Response>;
  const queuedTicket = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM ClientSession WHERE id = ${sessions[0].id} FOR UPDATE`;
    queuedHeartbeat = heartbeat(request(sessions[0].id));
    return tx.oJLoginTicket.create({ data: { ...ticketBase, createdAt: new Date(), status: 'ISSUED' } });
  });
  const queuedData = (await (await queuedHeartbeat).json()).data;
  assert.equal(queuedData.ojLoginRetryId, queuedTicket.id);
  assert.equal(await latestOjLoginRetryId(sessions[0]), queuedTicket.id);
  const cookieRequest = (retryId: string) => new Request('http://localhost/api/client/oj-cookie', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: sessions[0].id, retryId }),
  });
  assert.equal((await ojCookie(cookieRequest(ticketId))).status, 409);

  const beforeReplacement = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  let oldDesktopHeartbeat!: Promise<Response>;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM ClientSession WHERE id = ${sessions[0].id} FOR UPDATE`;
    oldDesktopHeartbeat = heartbeat(request(sessions[0].id));
    await tx.clientSession.updateMany({ where: { id: sessions[0].id }, data: { desktopTokenHash: hashClientSessionToken(randomUUID()) } });
  });
  assert.equal((await oldDesktopHeartbeat).status, 401);
  const afterReplacement = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  assert.equal(afterReplacement.lastDesktopSeenAt?.getTime(), beforeReplacement.lastDesktopSeenAt?.getTime());
  await db.clientSession.updateMany({ where: { id: sessions[0].id }, data: { desktopTokenHash: tokenHash } });

  // A historical session with inconsistent foreign keys cannot read either
  // exam's configuration or renew its clock, even with its original token.
  await db.clientSession.updateMany({ where: { id: sessions[0].id }, data: { examId: otherExamId } });
  const previous = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  const invalid = await heartbeat(request(sessions[0].id));
  assert.equal(invalid.status, 404);
  const invalidCookie = await ojCookie(cookieRequest(queuedTicket.id));
  assert.equal(invalidCookie.status, 404);
  const after = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  assert.deepEqual(after, previous);
  await db.clientSession.updateMany({ where: { id: sessions[0].id }, data: { examId } });
  console.log('PASS: browser policies, current ticket after a lock wait, desktop-only scoped retry and cross-exam rejection.');

  // A slow or duplicated request for one candidate must not occupy the whole
  // pool with row-lock waiters. Keep one request deliberately pending while a
  // different candidate completes, then drain every queued request.
  if (Number(database.searchParams.get('connection_limit') || 8) > 1) {
    let unlock!: () => void, started!: () => void;
    const released = new Promise<void>(resolve => { unlock = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const held = withSessionWrite(sessions[0].id, async () => { started(); await released; });
    await entered;
    const burst = Array.from({ length: 100 }, () => heartbeat(request(sessions[0].id)));
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const unaffected = await Promise.race([
        heartbeat(request(sessions[1].id)),
        new Promise<never>((_, reject) => { watchdog = setTimeout(() => reject(new Error('unrelated candidate blocked by session lock waiters')), 2000); }),
      ]);
      assert.equal(unaffected.status, 200);
    } finally { if (watchdog) clearTimeout(watchdog); unlock(); }
    await held;
    assert.ok((await Promise.all(burst)).every(response => response.status === 200));
    console.log('PASS: 100 requests queued on one held session do not block another candidate.');
  }

  // Persistent scanner failures create one episode under real concurrent DB
  // writes; successful scans must leave the proctor-controlled lock in place.
  const failures = await Promise.all(Array.from({ length: 30 }, () => heartbeat(request(sessions[0].id, 'DESKTOP', { peripheralScanOk: false, peripheralsFingerprint: 'stale-value' }))));
  assert.ok(failures.every(response => response.status === 200));
  assert.equal(await db.alert.count({ where: { sessionId: sessions[0].id, type: 'PERIPHERAL_CHANGED' } }), 1);
  const failedRow = await db.clientSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
  assert.equal(failedRow.lockdown, false, 'a failed scanner is not evidence of an attached peripheral');
  assert.equal(failedRow.lastPeripheralsFingerprint, baseline);
  const recovered = await heartbeat(request(sessions[0].id));
  assert.equal((await recovered.json()).data.session.lockdown, false);
  const changed = await heartbeat(request(sessions[0].id, 'DESKTOP', { peripheralScanOk: true, peripheralsFingerprint: `usb-v5:${'b'.repeat(64)}` }));
  assert.equal((await changed.json()).data.session.lockdown, true);
  const afterChange = await heartbeat(request(sessions[0].id));
  assert.equal((await afterChange.json()).data.session.lockdown, true);
  console.log('PASS: exact public response, both-side clocks, one scanner failure alert without a false lock, confirmed USB-change locking and persistent proctor lock.');
} finally {
  await db.exam.deleteMany({ where: { id: { in: [examId, otherExamId].filter(Boolean) } } });
  await db.$disconnect();
}
