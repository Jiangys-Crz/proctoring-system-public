// Requires an isolated, local MySQL schema with the recording tables.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { prisma } from '../src/lib/db';
import { deletionStorage, processFileDeletions, queueFileDeletion } from '../src/lib/file-deletion';
import { defaultStorageSettings } from '../src/lib/settings';

const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/);
const actor = 'orphan-publish-' + randomUUID();
let releaseDelete!: () => void, startedDelete!: () => void;
const deleting = new Promise<void>(resolve => { startedDelete = resolve; });
const release = new Promise<void>(resolve => { releaseDelete = resolve; });
const deleted: string[] = [];
const s3 = createServer(async (req, res) => {
  if (req.method !== 'DELETE') { res.writeHead(405).end(); return; }
  deleted.push(req.url!.split('?')[0]);
  startedDelete();
  await release;
  res.writeHead(204).end();
});
await new Promise<void>(resolve => s3.listen(0, '127.0.0.1', resolve));
const storage = deletionStorage({ ...defaultStorageSettings, provider: 'S3', s3: {
  endpoint: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`, bucket: 'orphan-test', region: 'us-east-1',
  accessKeyId: 'local-fixture', secretAccessKey: 'local-fixture', forcePathStyle: true,
} });
let examId = '';
let processing: Promise<number> | undefined;
try {
  const now = new Date();
  const exam = await prisma.exam.create({ data: { examCode: String(randomInt(1e9, 1e10)), name: actor,
    startAt: now, latestStartAt: now, endAt: now, durationMinutes: 30, platform: 'HYDRO', platformBaseUrl: 'http://localhost',
    platformContestId: actor, contestType: 'INDIVIDUAL', rules: '' } });
  examId = exam.id;
  const candidate = await prisma.candidate.create({ data: { examId, examNumber: actor, seatNo: '1', password: 'local-fixture' } });
  const key = (ch: string) => `${examId}/${candidate.id}/stream_${ch.repeat(64)}.mp4`;
  const saved = key('a'), orphan = key('b');
  // Legacy audit rows have no examId. Hold the publisher transaction open
  // while the worker begins its claim, so the reference is still uncommitted.
  await queueFileDeletion(prisma, { kind: 'ORPHAN_MEDIA', objectPath: saved, storage, requestedById: actor });
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
    await tx.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'DESKTOP_SCREEN', objectPath: saved } });
    processing = processFileDeletions({ requestedById: actor });
    // MySQL 8 exposes actual waiters. Fail if the worker reaches storage (or
    // finishes) before waiting for the active publisher's Exam row lock.
    for (let polls = 0; ; polls++) {
      const [row] = await tx.$queryRaw<{ waiting: bigint }[]>`
        SELECT COUNT(*) AS waiting FROM performance_schema.data_lock_waits w
        JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
        WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'Exam'
          AND l.THREAD_ID = PS_CURRENT_THREAD_ID()
      `;
      if (Number(row.waiting)) break;
      assert.equal(deleted.length, 0, 'orphan deletion reached storage before publication committed');
      assert.ok(polls < 160, 'orphan worker did not wait for the exam lock');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }, { timeout: 10_000 });
  await processing;
  assert.deepEqual(deleted, []);
  assert.equal(await prisma.fileDeletionJob.count({ where: { objectPath: saved, requestedById: actor, completedAt: { not: null } } }), 1);
  await queueFileDeletion(prisma, { kind: 'ORPHAN_MEDIA', objectPath: orphan, storage, requestedById: actor });
  processing = processFileDeletions({ requestedById: actor });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([deleting, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('S3 deletion never started')), 5000);
    })]);
    // The claim remains visible, but a slow physical DELETE does not hold
    // the exam lock or block publication of the other candidates' segments.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE NOWAIT`;
      const claim = await tx.fileDeletionJob.findFirstOrThrow({ where: { objectPath: orphan, requestedById: actor } });
      assert.ok(claim.claimUntil && +claim.claimUntil > Date.now() && !claim.completedAt);
    });
  } finally { if (timeout) clearTimeout(timeout); releaseDelete(); }
  await processing;
  assert.deepEqual(deleted, [`/orphan-test/${orphan}`]);
  console.log('PASS: an uncommitted live recording survives a pending orphan claim; slow S3 deletion releases the exam lock and retains its claim.');
} finally {
  releaseDelete();
  await processing?.catch(() => {});
  await prisma.fileDeletionJob.deleteMany({ where: { requestedById: actor } });
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  await prisma.$disconnect();
  s3.closeAllConnections();
  await new Promise<void>(resolve => s3.close(() => resolve()));
}
