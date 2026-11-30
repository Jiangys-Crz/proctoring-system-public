import assert from 'node:assert/strict';
import { mkdir, writeFile, access, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../src/lib/db';
import { getStorageSettings } from '../src/lib/settings';
import { auditManagedMediaKey, auditStorageOrphans } from '../src/lib/storage-orphan-audit';
import { processFileDeletions } from '../src/lib/file-deletion';
import { signedLocalObjectUrl } from '../src/lib/storage';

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
  const stable = key(`live/session/${'e'.repeat(32)}/live-DESKTOP_SCREEN.webp`);
  const qa = `qa/${examId}/${candidate.id}/1735689600000-${uuid}-question-image.webp`;
  const partial = `${orphan}.${uuid}.tmp`;
  async function write(key: string, date: Date) {
    const file = path.join(root, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'audit fixture');
    await utimes(file, date, date);
  }
  await Promise.all([unknown, referenced, orphan, lateLink, stable, qa, partial].map(key => write(key, old)));
  await write(fresh, now);
  assert.ok(auditManagedMediaKey(qa));
  await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'ROOM_VIDEO', objectPath: referenced } });
  await prisma.examQuestion.create({ data: { examId, candidateId: candidate.id, content: `![fixture](${signedLocalObjectUrl(qa)})` } });
  const dry = await auditStorageOrphans({ now });
  assert.equal(dry.candidateFiles, 4);
  assert.equal(dry.reportOnly, 1);
  assert.equal(dry.unmanaged, 1);
  assert.equal(dry.queued, 0);
  assert.equal(await prisma.fileDeletionJob.count({ where: { requestedById: 'orphan-audit' } }), 0);
  assert.equal((await auditStorageOrphans({ apply: true, now })).queued, 3);
  await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'DESKTOP_SCREEN', objectPath: lateLink } });
  await processFileDeletions({ requestedById: 'orphan-audit' });
  for (const item of [unknown, fresh, referenced, lateLink, stable, qa]) await access(path.join(root, item));
  for (const item of [orphan, partial]) await assert.rejects(access(path.join(root, item)), { code: 'ENOENT' });
  console.log('Read-only audit, durable cleanup, late references, historical QA, and age/prefix protection passed.');
} finally {
  await prisma.fileDeletionJob.deleteMany({ where: { requestedById: 'orphan-audit' } });
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  await rm(root, { recursive: true, force: true });
  await prisma.$disconnect();
}
