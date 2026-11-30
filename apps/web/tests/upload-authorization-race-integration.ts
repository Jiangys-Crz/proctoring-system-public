// Disposable database coverage for authority changes while a file is decoded/stored.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../src/lib/db';
import { getStorageSettings } from '../src/lib/settings';
import { hashUploadTicket } from '../src/lib/upload-security';
import { createClientSessionToken } from '../src/lib/client-auth';
import { processFileDeletions } from '../src/lib/file-deletion';
import { POST } from '../src/app/api/client/upload/route';

const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/, 'requires an isolated recording QA database');
const marker = `upload-race-${randomUUID()}`;
const originals = { grant: prisma.materialUploadGrant.findUnique, pair: prisma.pairingSession.findUnique, session: prisma.clientSession.findFirst };
const pairIds: string[] = [];
let examId = '', root = '';
try {
  const settings = await getStorageSettings(); assert.equal(settings.provider, 'LOCAL');
  root = path.resolve(process.cwd(), settings.localUploadDir);
  const now = Date.now();
  const exam = await prisma.exam.create({ data: { examCode: String(randomInt(1000000000, 10000000000)), name: marker,
    startAt: new Date(now - 60_000), latestStartAt: new Date(now + 3_600_000), endAt: new Date(now + 7_200_000), durationMinutes: 120,
    platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: marker, contestType: 'INDIVIDUAL', rules: marker, saveFullRecording: true } });
  examId = exam.id;
  const candidate = await prisma.candidate.create({ data: { examId, examNumber: marker, password: marker, seatNo: 'QA' } });
  const video = await readFile(new URL('./fixtures/material-room.webm', import.meta.url));
  async function grant() {
    const pair = await prisma.pairingSession.create({ data: { pairCode: String(randomInt(100000, 1000000)), desktopDeviceId: marker,
      purpose: 'INITIAL', expiresAt: new Date(now + 300_000) } });
    pairIds.push(pair.id);
    const token = randomUUID();
    const row = await prisma.materialUploadGrant.create({ data: { tokenHash: hashUploadTicket(token), examId, candidateId: candidate.id,
      pairingId: pair.id, deviceId: marker, expiresAt: new Date(now + 300_000) } });
    return { token, row, pair };
  }
  async function uploadMaterial(token: string) {
    const form = new FormData();
    form.set('examId', examId); form.set('channel', 'ROOM_VIDEO');
    form.set('file', new File([Uint8Array.from(video)], 'room.webm', { type: 'video/webm' }));
    const response = await POST(new Request('http://localhost/api/client/upload', { method: 'POST', body: form,
      headers: { 'x-proctor-upload-ticket': token } }));
    const body = await response.json();
    assert.equal(response.status, 401, JSON.stringify(body));
  }

  const deleted = await grant();
  prisma.materialUploadGrant.findUnique = (async (args: any) => {
    const row = await originals.grant(args);
    if (args.where.tokenHash === deleted.row.tokenHash) await prisma.materialUploadGrant.delete({ where: { id: deleted.row.id } });
    return row;
  }) as typeof originals.grant;
  await uploadMaterial(deleted.token);
  prisma.materialUploadGrant.findUnique = originals.grant;
  assert.equal(await prisma.fileDeletionJob.count({ where: { examId } }), 0, 'deleted admission grants fail before writing a file');

  const consumed = await grant();
  prisma.materialUploadGrant.findUnique = (async (args: any) => {
    const row = await originals.grant(args);
    if (args.where.id === consumed.row.id) await prisma.materialUploadGrant.update({ where: { id: consumed.row.id }, data: { consumedAt: new Date() } });
    return row;
  }) as typeof originals.grant;
  await uploadMaterial(consumed.token);
  prisma.materialUploadGrant.findUnique = originals.grant;
  assert.equal(await prisma.fileDeletionJob.count({ where: { examId } }), 1, 'consumed during decoding queues cleanup after storage');

  const claimed = await grant();
  let pairReads = 0;
  prisma.pairingSession.findUnique = (async (args: any) => {
    const row = await originals.pair(args);
    if (args.where.id === claimed.pair.id && ++pairReads === 2) await prisma.pairingSession.update({ where: { id: claimed.pair.id }, data: { claimedAt: new Date() } });
    return row;
  }) as typeof originals.pair;
  await uploadMaterial(claimed.token);
  prisma.pairingSession.findUnique = originals.pair;
  assert.equal(await prisma.fileDeletionJob.count({ where: { examId } }), 2, 'a pair claimed during decoding cannot publish material');

  const token = createClientSessionToken();
  const nextToken = createClientSessionToken();
  const session = await prisma.clientSession.create({ data: { examId, candidateId: candidate.id, desktopDeviceId: marker,
    desktopTokenHash: token.tokenHash, status: 'IN_EXAM' } });
  let rotated = false;
  prisma.clientSession.findFirst = (async (args: any) => {
    const row = await originals.session(args);
    if (row && !rotated) {
      await prisma.clientSession.update({ where: { id: session.id }, data: { desktopTokenHash: nextToken.tokenHash } });
      rotated = true;
    }
    return row;
  }) as typeof originals.session;
  const filesBeforeRecording = (await readdir(path.join(root, examId), { recursive: true })).sort();
  let bodyReads = 0;
  async function uploadRecording(credential: string, expectedStatus: number) {
    const body = new ReadableStream({
      pull(controller) {
        bodyReads++;
        controller.error(new Error('Legacy recording body must remain unread'));
      },
    }, { highWaterMark: 0 });
    const requestOptions: RequestInit & { duplex: 'half' } = { method: 'POST', duplex: 'half', body,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'multipart/form-data; boundary=legacy-recording' } };
    const response = await POST(new Request('http://localhost/api/client/upload', requestOptions));
    const responseBody = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(responseBody));
    if (expectedStatus === 200) assert.deepEqual(responseBody.data, { discarded: true, reason: 'server_recording' });
  }
  await uploadRecording(token.token, 200);
  assert.equal(rotated, true);
  prisma.clientSession.findFirst = originals.session;
  await uploadRecording(token.token, 401);
  await uploadRecording(nextToken.token, 200);
  assert.equal(bodyReads, 0);
  assert.deepEqual((await readdir(path.join(root, examId), { recursive: true })).sort(), filesBeforeRecording);
  assert.equal(await prisma.mediaSegment.count({ where: { examId } }), 0);
  assert.equal(await prisma.fileDeletionJob.count({ where: { examId } }), 2, 'legacy recording requests write no objects');
  const jobs = await prisma.fileDeletionJob.findMany({ where: { examId } });
  await processFileDeletions({ examId });
  assert.equal(await prisma.fileDeletionJob.count({ where: { examId, completedAt: null } }), 0);
  for (const job of jobs) await assert.rejects(readFile(path.join(root, job.objectPath)), { code: 'ENOENT' });
  console.log(JSON.stringify({ ok: true, deletedGrantRejected: true, consumedGrantRejected: true, claimedPairRejected: true,
    staleTokenRejected: true, legacyRecordingBodiesRead: bodyReads, orphanedFilesCleaned: jobs.length }));
} finally {
  prisma.materialUploadGrant.findUnique = originals.grant;
  prisma.pairingSession.findUnique = originals.pair;
  prisma.clientSession.findFirst = originals.session;
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  await prisma.pairingSession.deleteMany({ where: { id: { in: pairIds } } });
  if (root && examId) await rm(path.join(root, examId), { recursive: true, force: true });
  await prisma.$disconnect();
}
