// Run against an isolated local MySQL schema and local working directory.
import assert from 'node:assert/strict';
import { randomInt, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../src/lib/db';
import { archiveFullRecording, fullRecordingTrackId, fullRecordingTracks, releaseArchivedWorkingFiles } from '../src/lib/full-recording-archive';
import { processFileDeletions } from '../src/lib/file-deletion';

const db = new URL(process.env.DATABASE_URL || '');
assert.equal(db.hostname, '127.0.0.1');
assert.match(db.pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/);
const root = process.env.PROCTOR_UPLOAD_DIR!;
assert.ok(root && path.isAbsolute(root));
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const start = Date.now() - 20 * 60_000;
const at = (seconds: number) => new Date(start + seconds * 1000);
const exam = await prisma.exam.create({ data: { examCode: String(randomInt(1000000000, 10000000000)), name: 'Archive integration', startAt: at(0), endAt: at(3),
  latestStartAt: at(0), durationMinutes: 1, platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: 'archive-test', contestType: 'TEAM', rules: 'test' } });
try {
  const owner = await prisma.candidate.create({ data: { examId: exam.id, examNumber: 'A', password: 'fixture', seatNo: 'A' } });
  const examId = exam.id, candidateId = owner.id;
  await mkdir(path.join(root, examId, candidateId), { recursive: true });
  const login = (begin: number, end: number, memberStudentId: string) => prisma.clientSession.create({ data: { examId, candidateId,
    startedAt: at(begin), endedAt: at(end), memberName: '同名', memberStudentId } });
  const [first, reconnected, teammate] = await Promise.all([login(0, 1, 'A1'), login(2, 3, 'A1'), login(0, 1, 'A2')]);
  const channel = 'DESKTOP_SCREEN';
  const seed = { examId, candidateId, channel, session: first } as const;
  const id = fullRecordingTrackId(examId, candidateId, channel, first);
  const lookup = () => prisma.fullRecordingArchive.findUniqueOrThrow({ where: { id } });
  const pixel = (key: string, pos: number) => [...execFileSync(ffmpeg, ['-v','error','-ss', String(pos), '-i', path.join(root, key), '-frames:v','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-'])];
  async function segment(s: typeof first, pos: number, color: string, incidentRecording = false) {
    const source = 'stream_' + createHash('sha256').update(randomUUID()).digest('hex');
    const objectPath = [examId, candidateId, source + '.mp4'].join('/');
    const file = path.join(root, objectPath);
    execFileSync(ffmpeg, ['-v','error','-f','lavfi','-i','color=c=' + color + ':s=96x64:r=25:d=1','-c:v','libx264','-threads','1',file]);
    return prisma.mediaSegment.create({ data: { id: source, examId, candidateId, sessionId: s.id, channel, startedAt: at(pos),
      endedAt: at(pos+1), receivedAt: at(pos+2), liveRecordingExpiresAt: at(pos+1+15*86400), byteSize: (await stat(file)).size,
      durationSeconds: 1, fullRecording: true, incidentRecording, objectPath } });
  }
  const red = await segment(first, 0, 'red', true), blue = await segment(reconnected, 2, 'blue');
  await segment(teammate, 0, 'yellow');
  assert.equal((await fullRecordingTracks(examId, { id: candidateId })).length, 2);
  assert.equal(await archiveFullRecording(seed), true);
  const old = await lookup();
  assert.deepEqual(old.coverage, [[+at(0), +at(1)], [+at(2), +at(3)]]);
  assert.equal(+old.expiresAt,+at(3+15*86400));
  assert.ok(pixel(old.objectPath, .5)[0] > 180);
  assert.ok(pixel(old.objectPath, 1.5).every(n => n < 12));
  assert.ok(pixel(old.objectPath, 2.5)[2] > 180);
  assert.equal(await archiveFullRecording(seed), false);
  await processFileDeletions({ examId }, 100);
  await access(path.join(root, blue.objectPath));
  await access(path.join(root, red.objectPath));
  const filled = await segment(reconnected, 1, 'lime', true);
  const pending = (await fullRecordingTracks(examId, { id: candidateId })).find(t => t.id === id)!;
  assert.equal(pending.ready, false);
  assert.equal(pending.objectPath, old.objectPath);
  await prisma.mediaSegment.update({ where: { id: filled.id }, data: { byteSize: { increment: 1 } } });
  await assert.rejects(archiveFullRecording(seed), /Incomplete full recording input/);
  assert.equal((await lookup()).objectPath, old.objectPath);
  await prisma.mediaSegment.update({ where: { id: filled.id }, data: { byteSize: { decrement: 1 } } });
  assert.equal(await archiveFullRecording(seed), true);
  const repaired = await lookup();
  assert.deepEqual(repaired.coverage, [[+at(0), +at(3)]]);
  assert.ok(pixel(repaired.objectPath, .5)[0] > 180);
  assert.ok(pixel(repaired.objectPath, 1.5)[1] > 180);
  assert.ok(pixel(repaired.objectPath, 2.5)[2] > 180);
  await prisma.alert.create({ data: { examId, candidateId, sessionId: first.id, type: 'SCREEN_SWITCH', message: 'test', createdAt: at(.5) } });
  await releaseArchivedWorkingFiles(new Date(Date.now()+25*3600_000));
  await processFileDeletions({ examId }, 100);
  await access(path.join(root, red.objectPath));
  await assert.rejects(access(path.join(root, filled.objectPath)), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, blue.objectPath)), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, old.objectPath)), { code: 'ENOENT' });
  assert.equal((await readFile(path.join(root, repaired.objectPath))).length, Number(repaired.byteSize));
  console.log('PASS full recording across reconnect, distinct teammates, gap pixels, late repair, safe retry, working file and evidence retention');
} finally {
  await prisma.exam.delete({ where: { id: exam.id } });
  await prisma.$disconnect();
}
