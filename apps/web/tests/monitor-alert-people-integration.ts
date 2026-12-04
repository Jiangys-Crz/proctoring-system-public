// Run against a standalone local MySQL QA database after applying the Prisma schema.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa$/);
const db = new PrismaClient({ log: [{ level: 'query', emit: 'event' }] });
(globalThis as typeof globalThis & { prisma?: PrismaClient }).prisma = db;
const { countMonitorAlertPeople, listMonitorAlertPeople, listCandidateAlerts, monitorAlertDetail, acknowledgeCandidateAlerts } = await import('../src/lib/monitor-alert-people');
const { loadMonitorData } = await import('../src/lib/monitor-state-data');

const marker = 'people-' + randomUUID();
const numCandidates = 200, perCandidate = 200, pageSize = 25;
const filters = { status: 'pending' as const, page: 1, pageSize };
const calls: string[] = [];
let tracking = false;
db.$on('query', event => { if (tracking) calls.push(event.query); });
let examId = '', userId = '';
async function sample<T>(load: () => Promise<T>) {
  await load();
  const times = [];
  let result!: T;
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    result = await load();
    times.push(performance.now() - start);
  }
  return { result, medianMs: Number(times.sort((a, b) => a - b)[2].toFixed(2)), bytes: Buffer.byteLength(JSON.stringify(result)) };
}

try {
  const now = Date.now();
  const exam = await db.exam.create({ data: { examCode: String(randomInt(1e9, 1e10)), name: marker,
    platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: marker, contestType: 'INDIVIDUAL',
    startAt: new Date(now), latestStartAt: new Date(now), endAt: new Date(now + 36e5), durationMinutes: 60, rules: '' } });
  examId = exam.id;
  const proctor = await db.user.create({ data: { username: marker, role: 'ADMIN' } });
  userId = proctor.id;
  const managerScope = { examId, userId, manageable: true };
  const roomScope = { ...managerScope, manageable: false };
  const roster = Array.from({ length: numCandidates }, (_, i) => ({
    id: marker + '-c' + i, examId, examNumber: String(i), seatNo: String(i), name: 'QA candidate ' + i, password: 'fixture',
  }));
  await db.candidate.createMany({ data: roster });
  const room = await db.examRoom.create({ data: { examId, name: 'QA room',
    proctors: { create: { userId } }, candidates: { create: roster.filter((_, i) => !(i % 2)).map(c => ({ candidateId: c.id })) } } });
  const sessions = roster.map((candidate, i) => ({ id: marker + '-s' + i, examId, candidateId: candidate.id, status: 'FINISHED' as const }));
  await db.clientSession.createMany({ data: sessions });
  for (let offset = 0; offset < numCandidates; offset += 4) {
    const alerts = roster.slice(offset, offset + 4).flatMap((candidate, j) => Array.from({ length: perCandidate }, (_, k) => {
      const i = offset + j;
      return { id: marker + '-' + i + '-' + k, examId, candidateId: candidate.id, sessionId: sessions[i].id,
        createdAt: new Date(now - 86_400_000 + (i * perCandidate + k) * 1000), type: 'SCREEN_SWITCH' as const,
        message: 'synthetic monitor event ' + k, acknowledgedAt: i % 4 === 3 || k < 40 ? new Date(now) : null };
    }));
    await db.alert.createMany({ data: alerts });
  }
  tracking = true;
  const legacy = await sample(async () => {
    const data = await loadMonitorData(examId, userId, true);
    return data.alerts;
  });
  assert.equal(legacy.result.length, 80);
  assert.equal(new Set(legacy.result.map(a => a.candidateId)).size, 1, 'a single noisy candidate hides the others under the global limit');
  const badge = await sample(() => countMonitorAlertPeople(managerScope));
  const listing = await sample(() => listMonitorAlertPeople(managerScope, filters));
  assert.equal(badge.result, 150);
  assert.equal(listing.result.totalPeople, 150);
  assert.equal(listing.result.people.length, pageSize);
  assert.ok(listing.result.people.every(p => p.totalCount === 200 && p.pendingCount === 160));
  assert.deepEqual(listing.result.people.map(p => p.latestAt), [...listing.result.people].map(p => p.latestAt).sort((a, b) => +b - +a));
  calls.length = 0;
  const detail = await listCandidateAlerts(roomScope, roster[0].id, filters);
  assert.equal(detail?.total, 160);
  assert.equal(detail.items.length, pageSize);
  assert.ok(calls.every(sql => !sql.includes('MediaSegment')), 'browsing a page does not load evidence');
  assert.equal(await countMonitorAlertPeople(roomScope), 100);
  const all = await listMonitorAlertPeople(roomScope, { ...filters, status: 'all', page: 4 });
  assert.equal(all.totalPeople, 100); assert.ok(all.people.every(p => Number(p.candidate.examNumber) % 2 === 0));
  assert.equal((await listMonitorAlertPeople(managerScope, { ...filters, status: 'all' })).totalPeople, 200);
  assert.equal((await listMonitorAlertPeople({ ...managerScope, roomId: room.id }, filters)).totalPeople, 100);
  const beyond = await listMonitorAlertPeople(roomScope, { ...filters, page: 1000 });
  assert.deepEqual(beyond.people, []); assert.equal(beyond.totalPeople, 100);
  const invisible = roster[1].id;
  assert.equal(await listCandidateAlerts(roomScope, invisible, filters), null);
  assert.equal(await monitorAlertDetail(roomScope, invisible, marker + '-1-199'), null);
  const event = await monitorAlertDetail(roomScope, roster[0].id, detail.items[0].id);
  assert.equal(event?.item.id, detail.items[0].id); assert.ok(event.item.evidence);
  const base = process.env.MONITOR_NOTIFICATIONS_QA_BASE;
  if (base) {
    assert.equal(new URL(base).hostname, '127.0.0.1');
    const { createSessionToken } = await import('../src/lib/auth');
    const endpoint = base + '/api/exams/' + examId + '/monitor-alerts';
    const headers = { cookie: 'cwnupaa_proctor_session=' + createSessionToken(proctor), origin: base, 'content-type': 'application/json' };
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal((await fetch(endpoint + '?candidateId=' + invisible, { headers })).status, 404);
    assert.equal((await fetch(endpoint + '?candidateId=' + invisible + '&alertId=' + marker + '-1-199', { headers })).status, 404);
    assert.equal((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ candidateId: invisible, ids: [marker + '-1-199'] }) })).status, 404);
    const past = await fetch(endpoint + '?page=1000', { headers });
    assert.equal(past.status, 200);
    const result = (await past.json()).data;
    assert.equal(result.totalPeople, 100); assert.deepEqual(result.people, []);
  }
  assert.equal(await acknowledgeCandidateAlerts(roomScope, invisible, [marker + '-1-199']), null);
  assert.equal(await acknowledgeCandidateAlerts(roomScope, roster[0].id, [detail.items[0].id, marker + '-1-199']), null);
  assert.equal((await listCandidateAlerts(roomScope, roster[0].id, filters))?.total, 160);
  const newEvent = await db.alert.create({ data: { examId, candidateId: roster[0].id, sessionId: sessions[0].id, type: 'SCREEN_SWITCH', message: 'after snapshot' } });
  const snapshot = detail.items.map(a => a.id);
  const [first, retry] = await Promise.all([acknowledgeCandidateAlerts(roomScope, roster[0].id, snapshot), acknowledgeCandidateAlerts(roomScope, roster[0].id, snapshot)]);
  assert.equal((first?.count ?? 0) + (retry?.count ?? 0), pageSize);
  assert.equal((await db.alert.findUniqueOrThrow({ where: { id: newEvent.id } })).acknowledgedAt, null);
  const updated = await listCandidateAlerts(roomScope, roster[0].id, filters);
  assert.equal(updated?.total, 160 + 1 - pageSize);
  const summary = await loadMonitorData(examId, userId, true, true);
  assert.equal(summary.pendingAlertPeople, 150); assert.deepEqual(summary.alerts, []);
  console.log(JSON.stringify({ candidates: numCandidates, alerts: numCandidates * perCandidate, pageSize,
    oldSnapshot: { distinctPeople: 1, bytes: legacy.bytes, fullMonitorLoadMedianMs: legacy.medianMs },
    badge: { people: badge.result, medianMs: badge.medianMs },
    firstPage: { returned: listing.result.people.length, totalPeople: listing.result.totalPeople, bytes: listing.bytes, medianMs: listing.medianMs },
    detail: { rows: detail.items.length, bytes: Buffer.byteLength(JSON.stringify(detail)) } }));
} finally {
  if (examId) await db.exam.deleteMany({ where: { id: examId } });
  if (userId) await db.user.deleteMany({ where: { id: userId } });
  await db.$disconnect();
}
