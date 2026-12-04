// Run against a dedicated local QA database and a web instance using that database.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/db';
import { createSessionToken } from '../src/lib/auth';
import { createPairSecret } from '../src/lib/pairing-security';

const db = new URL(process.env.DATABASE_URL!);
const base = new URL(process.env.LATE_START_QA_BASE!);
if (![db.hostname, base.hostname].every(host => ['127.0.0.1', 'localhost'].includes(host)) || !/^\/proctor_late_(?:test|start_qa)$/.test(db.pathname)) throw new Error('Use a dedicated local QA database.');
const name = 'late-login-' + randomUUID();
const users: string[] = [];
let examId: string | undefined;

async function api(path: string, body?: object, cookie?: string) {
  const r = await fetch(new URL(path, base), { method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, ...(await r.json()) };
}
try {
  const now = Date.now();
  const exam = await prisma.exam.create({ data: { examCode: String(randomInt(1e9, 1e10)), name,
    startAt: new Date(now - 16 * 60_000), latestStartAt: new Date(now - 60_000), endAt: new Date(now + 60 * 60_000),
    durationMinutes: 76, published: true, platform: 'HYDRO', platformContestId: 'local', platformBaseUrl: 'http://localhost',
    contestType: 'INDIVIDUAL', contestRule: 'IOI', rules: '', ipLoginRestrictionEnabled: false } });
  examId = exam.id;
  async function user(suffix: string) {
    const u = await prisma.user.create({ data: { username: name + suffix, role: 'ADMIN' } });
    users.push(u.id);
    return { id: u.id, cookie: 'cwnupaa_proctor_session=' + createSessionToken(u) };
  }
  const proctor = await user('proctor'), outsider = await user('outsider');
  const room = await prisma.examRoom.create({ data: { name, examId, loginMode: 'CREDENTIALS', loginReviewMode: 'MANUAL',
    requireSecondCamera: false, proctors: { create: { userId: proctor.id } } } });
  async function person(n: number) {
    return prisma.candidate.create({ data: { examId: exam.id, name: 'QA ' + n, examNumber: String(n), password: name, seatNo: String(n), rooms: { create: { roomId: room.id } } } });
  }
  async function pair() {
    return prisma.pairingSession.create({ data: { purpose: 'INITIAL', pairCode: String(randomInt(1e5, 1e6)), pollTokenHash: createPairSecret('POLL').hash,
      desktopDeviceId: name, screenOk: true, desktopLoginIp: '127.0.0.1', expiresAt: new Date(Date.now() + 300_000) } });
  }
  const approved = await person(1), rejected = await person(2), ended = await person(3);
  const credentials = (examNumber: string, pairCode: string) => ({ examNumber, pairCode, examCode: exam.examCode, password: name });
  const firstPair = await pair();
  const body = credentials(approved.examNumber, firstPair.pairCode);
  const login = (data: object) => api('/api/client/credential-login', data);
  assert.equal((await login({ ...body, password: 'wrong' })).status, 401);
  assert.equal((await api('/api/client/candidate-verify', body)).status, 403, 'incorrect room login method');
  assert.equal(await prisma.loginRequest.count({ where: { examId } }), 0);
  const retries = await Promise.all([login(body), login(body), login(body)]);
  for (const response of retries) { assert.equal(response.status, 403); assert.match(response.message, /15 分钟.*已向监考提交/); }
  const [late] = await prisma.loginRequest.findMany({ where: { candidateId: approved.id } });
  assert.equal(late.lateAdmission, true);
  assert.equal(await prisma.loginRequest.count({ where: { candidateId: approved.id } }), 1);
  assert.equal(await prisma.clientSession.count({ where: { candidateId: approved.id } }), 0);
  const review = (id: string, decision: boolean, cookie: string) => api('/api/login-requests/' + id + '/review', { approved: decision }, cookie);
  assert.equal((await review(late.id, true, outsider.cookie)).status, 403);
  assert.deepEqual((await Promise.all([review(late.id, true, proctor.cookie), review(late.id, true, proctor.cookie)])).map(r => r.status).sort(), [200, 409]);
  const permission = await prisma.candidate.findUniqueOrThrow({ where: { id: approved.id } });
  assert.ok(permission.lateStartAllowedAt); assert.equal(permission.startedAt, null);
  assert.equal(await prisma.clientSession.count({ where: { candidateId: approved.id } }), 0);
  const fresh = await login(credentials(approved.examNumber, (await pair()).pairCode));
  assert.equal(fresh.status, 201);
  const session = await prisma.clientSession.findUniqueOrThrow({ where: { id: fresh.data.sessionId } });
  assert.equal(session.status, 'WAITING_REVIEW');
  assert.equal((await review(fresh.data.id, true, proctor.cookie)).status, 200, 'ordinary room review is still required');

  await prisma.examRoom.update({ where: { id: room.id }, data: { loginMode: 'SECOND_CAMERA_QR', requireSecondCamera: true, loginReviewMode: 'AUTO' } });
  const qr = credentials(rejected.examNumber, (await pair()).pairCode);
  const verify = (data: object) => api('/api/client/candidate-verify', data);
  assert.match((await verify(qr)).message, /15 分钟/);
  const pending = await prisma.loginRequest.findFirstOrThrow({ where: { candidateId: rejected.id, lateAdmission: true } });
  assert.equal((await review(pending.id, false, proctor.cookie)).status, 200);
  assert.equal((await review(pending.id, true, proctor.cookie)).status, 409);
  assert.match((await verify(qr)).message, /监考已拒绝/);
  assert.match((await api('/api/client/material-upload-ticket', { ...qr, miniProgramDeviceId: name })).message, /监考已拒绝/);
  assert.equal(await prisma.clientSession.count({ where: { candidateId: rejected.id } }), 0);
  assert.equal(await prisma.loginRequest.count({ where: { candidateId: rejected.id } }), 1);
  const history = await api('/api/login-requests?view=processed&examId=' + exam.id, undefined, proctor.cookie);
  assert.equal(history.status, 200);
  assert.equal(history.data.items.filter((r: { lateAdmission: boolean }) => r.lateAdmission).length, 2);

  await prisma.exam.update({ where: { id: exam.id }, data: { endAt: new Date(Date.now() - 1) } });
  assert.equal((await verify(credentials(ended.examNumber, (await pair()).pairCode))).status, 403);
  assert.equal(await prisma.loginRequest.count({ where: { candidateId: ended.id } }), 0);
  console.log('PASS late login deduplication, room authorization, concurrent decisions, fresh login, ordinary review, QR rejection, history and exam end');
} finally {
  await prisma.pairingSession.deleteMany({ where: { desktopDeviceId: name } });
  if (examId) await prisma.exam.deleteMany({ where: { id: examId } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
}
