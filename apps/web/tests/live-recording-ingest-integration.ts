// Run against a disposable local MySQL schema with a dedicated upload directory.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/);
const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let failReactionWrite = false;
let afterAlertRead: (() => Promise<void>) | undefined;
let beforeOrphanRead: ((ids: string[]) => Promise<void>) | undefined;
const db = client.$extends({ query: { alert: {
  async findMany({ args, query }) {
    const rows = await query(args);
    if (afterAlertRead) { const insert = afterAlertRead; afterAlertRead = undefined; await insert(); }
    return rows;
  },
}, fileDeletionJob: {
  async findMany({ args, query }) {
    const where = args.where?.id;
    if (beforeOrphanRead && typeof where === 'object' && Array.isArray(where.in)) await beforeOrphanRead(where.in);
    return query(args);
  },
}, reactionSegment: {
  async createMany({ args, query }) {
    const written = await query(args);
    if (failReactionWrite) throw new Error('Fixture failure after the final Reaction insert');
    return written;
  },
} } });
Object.assign(globalThis, { prisma: db });
let queries = 0, examLocks = 0;
client.$on('query', event => {
  queries++;
  if (event.query.includes('FROM Exam WHERE') && event.query.includes('FOR UPDATE')) examLocks++;
});
const { ingestLiveRecordings, scanLiveRecordingSpool } = await import('../src/lib/live-recordings');
const { getStorageSettings } = await import('../src/lib/settings');
const settings = await getStorageSettings();
assert.equal(settings.provider, 'LOCAL');
assert.ok(process.env.PROCTOR_UPLOAD_DIR && path.isAbsolute(process.env.PROCTOR_UPLOAD_DIR));
assert.equal(path.resolve(settings.localUploadDir), path.resolve(process.env.PROCTOR_UPLOAD_DIR));
const root = await mkdtemp(path.join(os.tmpdir(), 'recording-load-'));
const prefix = randomUUID();
const now = new Date();
const stamp = now.toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000.mp4');
const fixture = new URL('./fixtures/material-room.mp4', import.meta.url);
let examId = '';
try {
  const exam = await db.exam.create({ data: { name: prefix, examCode: String(randomInt(1e9, 1e10)),
    startAt: now, latestStartAt: now, endAt: new Date(+now + 600000), durationMinutes: 10,
    platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: prefix, contestType: 'INDIVIDUAL',
    rules: '', reactionConfig: { create: {} } } });
  examId = exam.id;
  const candidates = Array.from({ length: 200 }, (_, n) => ({ id: prefix + 'c' + n, examId,
    examNumber: String(n), seatNo: String(n), password: 'load-fixture' }));
  const sessions = candidates.map(({ id }, n) => ({ id: prefix + 's' + n, candidateId: id, examId }));
  await db.candidate.createMany({ data: candidates });
  await db.clientSession.createMany({ data: sessions });
  const active = candidates.slice(0, 100).map(({ id }, n) => ({ examId, candidateId: id, contestId: examId,
    submissionId: String(n), teamId: String(n), teamName: 'Fixture', problemId: 'A', problemLabel: 'A',
    sourceSubmittedAt: now, submissionObservedAt: now, windowStart: now, windowEnd: new Date(+now + 5000), status: 'TAIL' }));
  await db.reaction.createMany({ data: active });
  const dirs = sessions.flatMap(({ id }) => ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'].map(ch =>
    path.join(root, 'live', id + '_' + ch, ch === 'MOBILE_CAMERA' ? '100' : '101')));
  for (let i = 0; i < dirs.length; i += 30) await Promise.all(dirs.slice(i, i + 30).map(dir => mkdir(dir, { recursive: true })));
  const idle = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    assert.equal((await scanLiveRecordingSpool(root, now)).length, 0);
    idle.push(Math.round(performance.now() - start));
  }
  for (let i = 0; i < dirs.length; i += 30) await Promise.all(dirs.slice(i, i + 30).map(async dir => {
    await copyFile(fixture, path.join(dir, stamp));
    await writeFile(path.join(dir, stamp + '.complete'), '3\n');
  }));
  queries = 0; examLocks = 0;
  const start = performance.now();
  await ingestLiveRecordings(root, now);
  const elapsed = Math.round(performance.now() - start);
  const measured = { candidates: sessions.length, streams: dirs.length, idleScanMs: idle, ingestMs: elapsed, queries, examLocks };
  assert.ok(measured.examLocks > 0 && measured.examLocks <= 25, 'one exam lock per bounded batch');
  assert.ok(measured.queries < 500, 'queries must scale with batches instead of the number of sources');
  const rows = await db.mediaSegment.findMany({ where: { examId }, select: { candidateId: true, channel: true,
    objectPath: true, byteSize: true, reactionSegments: { select: { reaction: { select: { candidateId: true } } } } } });
  assert.equal(rows.length, dirs.length);
  const participants = new Set(active.map(({ candidateId }) => candidateId));
  for (const row of rows) {
    const links = participants.has(row.candidateId!) && row.channel !== 'MOBILE_CAMERA' ? [row.candidateId] : [];
    assert.deepEqual(row.reactionSegments.map(link => link.reaction.candidateId), links);
    assert.equal((await stat(path.join(settings.localUploadDir, row.objectPath))).size, row.byteSize);
  }
  assert.equal((await scanLiveRecordingSpool(root, now)).length, 0);
  // Two workers may discover the same burst. Quota admission, duplicate
  // claims and linking each accepted Reaction must be atomic under the exam lock.
  const bytes = (await stat(fixture)).size;
  await db.reactionConfig.update({ where: { examId }, data: { maxStorageBytes: BigInt(14 * bytes) } });
  const cacheDirs = sessions.slice(0, 32).flatMap(({ id }) => ['DESKTOP_CAMERA', 'DESKTOP_SCREEN']
    .map(ch => path.join(root, 'live', id + '_' + ch, '001')));
  for (const dir of cacheDirs) {
    await mkdir(dir, { recursive: true });
    await copyFile(fixture, path.join(dir, stamp));
    await writeFile(path.join(dir, stamp + '.complete'), '3');
  }
  const cacheSources = await scanLiveRecordingSpool(root, now);
  await Promise.all([ingestLiveRecordings(root, now), ingestLiveRecordings(root, now)]);
  const cached = await db.mediaSegment.findMany({ where: { examId, reactionCache: true },
    select: { id: true, _count: { select: { reactionSegments: true } } } });
  assert.equal(cached.length, 14);
  assert.ok(cached.every(row => row._count.reactionSegments === 1));
  assert.equal(await db.fileDeletionJob.count({ where: { examId, kind: 'MEDIA' } }), cacheDirs.length - 14);
  assert.equal((await scanLiveRecordingSpool(root, now)).length, 0);
  // A stale publisher finishes its already-started upload after a quota
  // rejection was physically deleted. Opening quota must not resurrect it.
  const denied = cacheSources.find(source => !cached.some(row => row.id === source.id))!;
  const owner = sessions.find(session => session.id === denied.sessionId)!;
  const objectPath = `${examId}/${owner.candidateId}/${denied.id}.mp4`;
  await rm(path.join(settings.localUploadDir, objectPath));
  const finished = await db.fileDeletionJob.updateMany({ where: { examId, objectPath }, data: { completedAt: now } });
  assert.equal(finished.count, 1);
  await db.reactionConfig.update({ where: { examId }, data: { maxStorageBytes: BigInt(100 * bytes) } });
  await copyFile(fixture, denied.filename);
  await writeFile(denied.filename + '.complete', '3');
  await ingestLiveRecordings(root, now);
  assert.equal(await db.mediaSegment.count({ where: { id: denied.id } }), 0);
  assert.equal(await db.fileDeletionJob.count({ where: { examId, objectPath, completedAt: null } }), 1);
  // Fail at the final Reaction write, after the immutable objects are stored
  // and the transaction has inserted MediaSegment. Both tables must roll back.
  const retryStamp = new Date(+now + 1000).toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000.mp4');
  for (const dir of dirs.slice(0, 2)) {
    await copyFile(fixture, path.join(dir, retryStamp));
    await writeFile(path.join(dir, retryStamp + '.complete'), '3');
  }
  const retry = await scanLiveRecordingSpool(root, now);
  assert.equal(retry.length, 2);
  failReactionWrite = true;
  try {
    await ingestLiveRecordings(root, now);
    assert.equal(await db.mediaSegment.count({ where: { id: { in: retry.map(row => row.id) } } }), 0);
    for (const row of retry) {
      await access(row.filename + '.complete');
      const stored = path.join(settings.localUploadDir, examId, candidates[0].id, row.id + '.mp4');
      assert.deepEqual(await readFile(stored), await readFile(row.filename));
    }
  } finally {
    failReactionWrite = false;
  }
  await Promise.all([ingestLiveRecordings(root, now), ingestLiveRecordings(root, now)]);
  assert.equal(await db.mediaSegment.count({ where: { id: { in: retry.map(row => row.id) } } }), 2);
  assert.equal(await db.reactionSegment.count({ where: { segmentId: { in: retry.map(row => row.id) } } }), 2);
  assert.equal((await scanLiveRecordingSpool(root, now)).length, 0);
  // Incident admission remains available even with zero Reaction storage.
  await db.reactionConfig.update({ where: { examId }, data: { maxStorageBytes: 0n } });
  const lateAt = new Date(+now + 300000);
  const incidentStamp = lateAt.toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000.mp4');
  for (const login of sessions.slice(0, 2)) {
    const d = path.join(root, 'live', login.id + '_DESKTOP_SCREEN', '011');
    await mkdir(d, { recursive: true });
    await copyFile(fixture, path.join(d, incidentStamp));
    await writeFile(path.join(d, incidentStamp + '.complete'), '3');
  }
  const waiting = await scanLiveRecordingSpool(root, lateAt);
  assert.equal(waiting.length, 2);
  await ingestLiveRecordings(root, lateAt);
  for (const row of waiting) {
    await access(row.filename); await access(row.filename + '.complete');
    assert.equal(await db.fileDeletionJob.count({ where: { objectPath: { endsWith: row.id + '.mp4' } } }), 0);
  }
  const alerted = await db.alert.create({ data: { examId, candidateId: candidates[0].id, sessionId: sessions[0].id,
    type: 'SCREEN_SWITCH', message: 'late', createdAt: new Date(+lateAt + 5000) } });
  await ingestLiveRecordings(root, alerted.createdAt);
  const saved = await db.mediaSegment.findMany({ where: { id: { in: waiting.map(row => row.id) } } });
  assert.equal(saved.length, 1); assert.equal(saved[0].sessionId, sessions[0].id);
  assert.ok(saved[0].incidentRecording && !saved[0].reactionCache);
  assert.deepEqual(await readFile(path.join(settings.localUploadDir, saved[0].objectPath)), await readFile(fixture));
  await ingestLiveRecordings(root, new Date(+lateAt + 90000));
  assert.equal((await scanLiveRecordingSpool(root, lateAt)).length, 0);
  assert.equal(await db.mediaSegment.count({ where: { id: { in: waiting.map(row => row.id) } } }), 1);

  // A delayed alert arrives after this batch's first lookup, on the first
  // poll beyond the waiting window. The final decision must see it.
  const lateDir = path.join(root, 'live', sessions[2].id + '_DESKTOP_SCREEN', '010');
  await mkdir(lateDir, { recursive: true });
  const lateFile = path.join(lateDir, incidentStamp);
  await copyFile(fixture, lateFile); await writeFile(lateFile + '.complete', '3');
  const [late] = await scanLiveRecordingSpool(root, lateAt);
  afterAlertRead = async () => {
    await client.alert.create({ data: { examId, candidateId: candidates[2].id, sessionId: sessions[2].id,
      type: 'SCREEN_SWITCH', message: 'arrived after first lookup', createdAt: new Date(+lateAt + 5000) } });
  };
  const afterWait = new Date(+lateAt + 90000);
  await ingestLiveRecordings(root, afterWait);
  await access(lateFile); await access(lateFile + '.complete');
  await ingestLiveRecordings(root, afterWait);
  assert.equal(await db.mediaSegment.count({ where: { id: late.id, incidentRecording: true } }), 1);
  await assert.rejects(access(lateFile), { code: 'ENOENT' });

  // A competing cache consumes the budget after preflight and before storage.
  // A provisional cleanup must not withdraw the immutable object from evidence.
  await db.reactionConfig.update({ where: { examId }, data: { maxStorageBytes: BigInt(200 * bytes) } });
  const raceDir = path.join(root, 'live', sessions[3].id + '_DESKTOP_SCREEN', '011');
  await mkdir(raceDir, { recursive: true });
  const raceFile = path.join(raceDir, incidentStamp);
  await copyFile(fixture, raceFile); await writeFile(raceFile + '.complete', '3');
  const [race] = await scanLiveRecordingSpool(root, lateAt);
  beforeOrphanRead = async () => {
    beforeOrphanRead = undefined;
    await client.reactionConfig.update({ where: { examId }, data: { maxStorageBytes: 0n } });
  };
  await ingestLiveRecordings(root, lateAt);
  await access(raceFile);
  const raceKey = `${examId}/${candidates[3].id}/${race.id}.mp4`;
  assert.equal(await db.fileDeletionJob.count({ where: { examId, objectPath: raceKey, kind: 'MEDIA' } }), 0);
  assert.equal(await db.fileDeletionJob.count({ where: { examId, objectPath: raceKey, requestedById: 'live-recording-spool' } }), 1);
  await db.alert.create({ data: { examId, candidateId: candidates[3].id, sessionId: sessions[3].id,
    type: 'SCREEN_SWITCH', message: 'late during quota race', createdAt: new Date(+lateAt + 5000) } });
  await ingestLiveRecordings(root, new Date(+lateAt + 5000));
  assert.equal(await db.mediaSegment.count({ where: { id: race.id, incidentRecording: true, reactionCache: false } }), 1);
  assert.equal(await db.fileDeletionJob.count({ where: { examId, objectPath: raceKey } }), 0);
  assert.deepEqual(await readFile(path.join(settings.localUploadDir, raceKey)), await readFile(fixture));

  const { deletionStorage, fileDeletionId, queueFileDeletion, processFileDeletions } = await import('../src/lib/file-deletion');
  const storage = deletionStorage(settings);
  const foreignStamp = new Date(+now + 600000).toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000.mp4');
  const staleSource = path.join(dirs[2], foreignStamp);
  await copyFile(fixture, staleSource); await writeFile(staleSource + '.complete', '3');
  const [stale] = await scanLiveRecordingSpool(root, now);
  const key = `${examId}/${candidates[0].id}/${stale.id}.mp4`;
  const local = path.join(settings.localUploadDir, key);
  const job = fileDeletionId('ORPHAN_MEDIA', key, storage);
  const cleanup = { kind: 'ORPHAN_MEDIA' as const, objectPath: key, storage, requestedById: 'fixture-audit' };
  await copyFile(fixture, local);
  await queueFileDeletion(db as typeof client, cleanup);
  await ingestLiveRecordings(root, now);
  assert.equal(await db.mediaSegment.count({ where: { id: stale.id } }), 0);
  await access(staleSource); await access(staleSource + '.complete');
  await processFileDeletions({ id: job });
  await assert.rejects(access(local), { code: 'ENOENT' });
  let checks = 0;
  beforeOrphanRead = async ids => {
    if (!ids.includes(job) || ++checks !== 2) return;
    // A new audit claim completes after the publisher writes the object and
    // before its catalogue check. The old completed job alone is harmless.
    await access(local);
    await client.fileDeletionJob.update({ where: { id: job }, data: { attempts: { increment: 1 }, completedAt: new Date() } });
    await rm(local);
  };
  try { await ingestLiveRecordings(root, now); } finally { beforeOrphanRead = undefined; }
  assert.equal(checks, 2); assert.equal(await db.mediaSegment.count({ where: { id: stale.id } }), 0);
  await access(staleSource); await access(staleSource + '.complete');
  await ingestLiveRecordings(root, now);
  assert.equal(await db.mediaSegment.count({ where: { id: stale.id } }), 1);
  assert.deepEqual(await readFile(local), await readFile(fixture));
  await assert.rejects(access(staleSource), { code: 'ENOENT' });
  await db.fileDeletionJob.delete({ where: { id: job } });
  console.log(JSON.stringify(measured));
} finally {
  if (examId) {
    await db.fileDeletionJob.deleteMany({ where: { examId } });
    await db.reaction.deleteMany({ where: { examId } });
    await db.exam.delete({ where: { id: examId } });
    await rm(path.join(settings.localUploadDir, examId), { recursive: true, force: true });
  }
  await rm(root, { recursive: true, force: true });
  await db.$disconnect();
}
