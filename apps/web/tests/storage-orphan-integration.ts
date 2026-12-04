import assert from 'node:assert/strict';
import { mkdir, writeFile, access, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { prisma } from '../src/lib/db';
import { getStorageSettings, saveStorageSettings } from '../src/lib/settings';
import { auditManagedMediaKey, auditStorageOrphans } from '../src/lib/storage-orphan-audit';
import { processFileDeletions } from '../src/lib/file-deletion';
import { publicObjectUrl, signedLocalObjectUrl } from '../src/lib/storage';
import { GET as downloadRecording } from '../src/app/api/uploads/file/[...key]/route';
import { expireFullRecordingArchives } from '../src/lib/recording-expiry-storage';
import { deleteRecordings } from '../src/lib/recording-deletion';
import { assertCandidateCanDelete } from '../src/lib/candidate-delete';

assert.match(new URL(process.env.DATABASE_URL || '').pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/);
assert.ok(process.env.PROCTOR_UPLOAD_DIR?.startsWith('/tmp/proctor-'));
const settings = await getStorageSettings();
assert.equal(settings.provider, 'LOCAL');
assert.equal(settings.localUploadDir, process.env.PROCTOR_UPLOAD_DIR);
const root = settings.localUploadDir;
const now = new Date();
const old = new Date(+now - 8 * 24 * 60 * 60_000);
const uuid = '174e33a5-7ce2-457a-a8f6-3219468cb39b';
let examId = '';
try {
  const exam = await prisma.exam.create({ data: { examCode: String(Date.now()).slice(-10), name: 'Storage orphan audit QA',
    startAt: old, latestStartAt: old, endAt: now, durationMinutes: 60, platform: 'HYDRO',
    platformBaseUrl: 'http://127.0.0.1', platformContestId: 'orphan-audit-test', contestType: 'INDIVIDUAL', rules: '' } });
  examId = exam.id;
  const candidate = await prisma.candidate.create({ data: { examId, name: 'Fixture', examNumber: '1', password: 'fixture', seatNo: '1' } });
  const key = (name: string) => `${examId}/${candidate.id}/${name}`;
  const unknown = key('operator-managed.mp4');
  const fresh = key(`media_${'a'.repeat(64)}-${'a'.repeat(32)}.webm`);
  const referenced = key(`media_${'b'.repeat(64)}-${'b'.repeat(32)}.webm`);
  const orphan = key(`stream_${'c'.repeat(64)}.mp4`);
  const lateLink = key(`stream_${'d'.repeat(64)}.mp4`);
  const archive = key(`full_${'a'.repeat(64)}.mp4`), expired = key(`full_${'b'.repeat(64)}.mp4`);
  const lateArchive = key(`full_${'c'.repeat(64)}.mp4`), orphanArchive = key(`full_${'d'.repeat(64)}.mp4`);
  const addArchive = (objectPath: string, expiresAt: Date) => prisma.fullRecordingArchive.create({ data: {
    id: objectPath.split('/').at(-1)!.slice(0, -4), examId, candidateId: candidate.id, channel: 'DESKTOP_SCREEN',
    objectPath, windowStart: old, windowEnd: now, expiresAt, sourceVersion: 'fixture', coverage: [], byteSize: 13n,
  } });
  const future = new Date(+now + 5 * 60_000);
  async function readArchive(objectPath: string) {
    const url = new URL((await publicObjectUrl(objectPath))!, 'http://localhost');
    assert.equal(url.pathname, '/api/uploads/file/' + objectPath);
    return downloadRecording(new Request(url, { headers: { range: 'bytes=0-4' } }), { params: Promise.resolve({ key: objectPath.split('/') }) });
  }
  const stable = key(`live/session/${'e'.repeat(32)}/live-DESKTOP_SCREEN.webp`);
  const qa = `qa/${examId}/${candidate.id}/1735689600000-${uuid}-question-image.webp`;
  const partial = `${orphan}.${uuid}.tmp`;
  async function write(key: string, date: Date) {
    const file = path.join(root, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'audit fixture');
    await utimes(file, date, date);
  }
  await Promise.all([unknown, referenced, orphan, lateLink, stable, qa, partial, archive, expired, lateArchive, orphanArchive].map(key => write(key, old)));
  await addArchive(archive, future);
  await addArchive(expired, old);
  const range = await readArchive(archive);
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'audit');
  assert.equal((await readArchive(expired)).status, 404);
  await assert.rejects(prisma.$transaction(tx => assertCandidateCanDelete(tx, examId, [candidate.id])), { status: 409 });
  let storageReads = 0;
  const s3 = createServer((req, res) => {
    storageReads++;
    assert.equal(req.url?.split('?')[0], '/test-recordings/' + archive);
    assert.equal(req.headers.range, 'bytes=0-4');
    res.writeHead(206, { 'content-length': 5, 'content-range': 'bytes 0-4/13' });
    res.end('cloud');
  });
  await new Promise<void>(resolve => s3.listen(0, '127.0.0.1', resolve));
  try {
    await saveStorageSettings({ ...settings, provider: 'S3', s3: { endpoint: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
      bucket: 'test-recordings', region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture', forcePathStyle: true, publicBaseUrl: 'https://cdn.example.test' } });
    const remote = await readArchive(archive);
    assert.equal(remote.status, 206);
    assert.equal(await remote.text(), 'cloud');
    assert.equal((await readArchive(expired)).status, 404);
    const forged = new Request('http://localhost/api/uploads/file/' + archive + '?sig=wrong&exp=9999999999');
    assert.equal((await downloadRecording(forged, { params: Promise.resolve({ key: archive.split('/') }) })).status, 403);
    assert.equal(storageReads, 1);
  } finally {
    s3.closeAllConnections(); s3.close();
    await saveStorageSettings(settings);
  }
  await write(fresh, now);
  assert.ok(auditManagedMediaKey(qa));
  await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'ROOM_VIDEO', objectPath: referenced } });
  await prisma.examQuestion.create({ data: { examId, candidateId: candidate.id, content: `![fixture](${signedLocalObjectUrl(qa)})` } });
  const dry = await auditStorageOrphans({ now });
  assert.equal(dry.candidateFiles, 6);
  assert.equal(dry.reportOnly, 1);
  assert.equal(dry.unmanaged, 1);
  assert.equal(dry.queued, 0);
  assert.equal(await prisma.fileDeletionJob.count({ where: { requestedById: 'orphan-audit' } }), 0);
  assert.equal((await auditStorageOrphans({ apply: true, now })).queued, 5);
  await addArchive(lateArchive, future);
  await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'DESKTOP_SCREEN', objectPath: lateLink } });
  await processFileDeletions({ requestedById: 'orphan-audit' });
  for (const item of [unknown, fresh, referenced, lateLink, stable, qa, archive, lateArchive]) await access(path.join(root, item));
  for (const item of [orphan, partial, orphanArchive]) await assert.rejects(access(path.join(root, item)), { code: 'ENOENT' });
  assert.equal(await expireFullRecordingArchives(now, examId), 1);
  assert.equal(await expireFullRecordingArchives(now, examId), 0);
  await processFileDeletions({ examId });
  await assert.rejects(access(path.join(root, expired)), { code: 'ENOENT' });
  await deleteRecordings({ id: 'storage-test-admin', role: 'SUPER_ADMIN' }, { examIds: [examId] });
  assert.equal((await readArchive(archive)).status, 404);
  await processFileDeletions({ examId });
  for (const item of [archive, lateArchive]) await assert.rejects(access(path.join(root, item)), { code: 'ENOENT' });
  console.log('Read-only audit, durable cleanup, late references, historical QA, and age/prefix protection passed.');
} finally {
  await prisma.fileDeletionJob.deleteMany({ where: { OR: [{ requestedById: 'orphan-audit' }, { examId }] } });
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  await rm(root, { recursive: true, force: true });
  await prisma.$disconnect();
}
