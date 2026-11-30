// Uses a disposable database and synthetic, server-segmented video.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../src/lib/db';
import { createClientSessionToken } from '../src/lib/client-auth';
import { POST as upload } from '../src/app/api/client/upload/route';
import { POST as reportAlert } from '../src/app/api/client/alerts/route';
import { getStorageSettings } from '../src/lib/settings';
import { processFileDeletions } from '../src/lib/file-deletion';
import { ingestLiveRecordings, LIVE_RECORDING_RETENTION_MS, liveRecordingMode } from '../src/lib/live-recordings';
import { expireLiveReactionCache, expireLiveRecordings } from '../src/lib/live-recording-worker';
import { evidenceForAlerts } from '../src/lib/alert-evidence';
import { expireReactionRecordings } from '../src/lib/reaction-retention';
import type { LiveChannel } from '../src/lib/media-read-token';
import type { LiveRecordingMode } from '../src/lib/media-recording-control';

const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_recording_qa(?:_[a-z_]+)?$/);
const marker = `recording-policy-${randomUUID()}`;
const temporary = await mkdtemp(path.join(os.tmpdir(), 'proctor-live-recording-test-'));
const now = new Date();
let examId = '', root = '';
try {
  assert.equal(LIVE_RECORDING_RETENTION_MS, 15 * 24 * 60 * 60_000);
  const settings = await getStorageSettings();
  assert.equal(settings.provider, 'LOCAL');
  root = path.resolve(settings.localUploadDir);
  const exam = await prisma.exam.create({ data: {
    examCode: String(randomInt(1000000000, 10000000000)), name: marker,
    startAt: new Date(+now - 300000), latestStartAt: new Date(+now + 3600000), endAt: new Date(+now + 7200000),
    durationMinutes: 120, platform: 'HYDRO', platformBaseUrl: 'http://localhost', platformContestId: marker,
    contestType: 'INDIVIDUAL', rules: marker, requireMiniProgram: false, requireFrontCamera: true,
    reactionConfig: { create: {} },
  } });
  examId = exam.id;
  assert.equal(liveRecordingMode(exam, 'DESKTOP_SCREEN'), '000');
  assert.equal(liveRecordingMode({ ...exam, reactionEnabled: true }, 'MOBILE_CAMERA'), '000');
  assert.equal(liveRecordingMode({ ...exam, saveFullRecording: true, reactionEnabled: true }, 'DESKTOP_SCREEN'), '101');
  const candidate = await prisma.candidate.create({ data: { examId, examNumber: marker, password: marker, seatNo: 'QA' } });
  const token = createClientSessionToken();
  const session = await prisma.clientSession.create({ data: { examId, candidateId: candidate.id, desktopTokenHash: token.tokenHash, status: 'IN_EXAM' } });
  const other = await prisma.clientSession.create({ data: { examId, candidateId: candidate.id, status: 'IN_EXAM' } });
  const fixture = new URL('./fixtures/material-room.mp4', import.meta.url);
  async function segment(channel: LiveChannel, mode: LiveRecordingMode, start: Date, owner = session.id, complete = true) {
    const timestamp = start.toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000');
    const directory = path.join(temporary, 'live', `${owner}_${channel}`, mode);
    await mkdir(directory, { recursive: true });
    const filename = path.join(directory, `${timestamp}.mp4`);
    await copyFile(fixture, filename);
    if (complete) await writeFile(`${filename}.complete`, '4.00\n');
    return filename;
  }

  const alertTime = new Date(+now - 60_000);
  const alert = await prisma.alert.create({ data: { examId, candidateId: candidate.id, sessionId: session.id,
    type: 'PROCESS_POLICY', message: marker, createdAt: alertTime } });
  const incidentBefore = new Date(+alertTime - 29_000), incidentAfter = new Date(+alertTime + 27_000);
  await segment('DESKTOP_SCREEN', '010', incidentBefore);
  await segment('DESKTOP_SCREEN', '010', incidentAfter);
  const wrongChannel = await segment('DESKTOP_CAMERA', '010', incidentBefore);
  const wrongSession = await segment('DESKTOP_SCREEN', '010', incidentBefore, other.id);
  const outside = await segment('DESKTOP_SCREEN', '010', new Date(+alertTime - 50_000));
  const open = await segment('DESKTOP_SCREEN', '100', new Date(+now - 5_000), session.id, false);
  const fullStart = new Date(+now - 13_000);
  await segment('DESKTOP_CAMERA', '100', fullStart);
  const cacheStart = new Date(+now - 20_000);
  await segment('DESKTOP_SCREEN', '001', cacheStart);
  const reaction = await prisma.reaction.create({ data: {
    examId, candidateId: candidate.id, contestId: marker, submissionId: '1', teamId: marker, teamName: marker,
    problemId: 'A', problemLabel: 'A', sourceSubmittedAt: cacheStart, submissionObservedAt: cacheStart,
    windowStart: cacheStart, windowEnd: new Date(+cacheStart + 6_000), status: 'TAIL',
  } });
  await ingestLiveRecordings(temporary, now);
  await ingestLiveRecordings(temporary, new Date(+now + 60_000));
  const rows = await prisma.mediaSegment.findMany({ where: { examId }, orderBy: { startedAt: 'asc' } });
  assert.equal(rows.length, 4);
  const incident = rows.filter(row => row.incidentRecording);
  assert.deepEqual(incident.map(row => row.startedAt), [incidentBefore, incidentAfter]);
  assert.ok(incident.every(row => row.sessionId === session.id && row.channel === 'DESKTOP_SCREEN'));
  const full = rows.find(row => row.fullRecording)!;
  assert.equal(full.channel, 'DESKTOP_CAMERA');
  assert.equal(+full.liveRecordingExpiresAt! - +full.endedAt!, LIVE_RECORDING_RETENTION_MS);
  const cache = rows.find(row => row.reactionCache)!;
  await prisma.alert.update({ where: { id: alert.id }, data: { evidencePath: incident[0].objectPath } });
  assert.equal((await prisma.reactionSegment.findUniqueOrThrow({ where: { reactionId_segmentId: { reactionId: reaction.id, segmentId: cache.id } } })).segmentId, cache.id);
  for (const file of [wrongChannel, wrongSession, outside]) await assert.rejects(access(file), { code: 'ENOENT' });
  await access(open);
  for (const row of rows) await access(path.join(root, row.objectPath));
  const evidence = (await evidenceForAlerts([alert])).get(alert.id)!;
  assert.equal(+evidence.windowEnd - +evidence.windowStart, 60_000);
  assert.equal(evidence.complete, false);
  assert.deepEqual(evidence.segments.map(row => row.startedAt), [incidentBefore, incidentAfter]);
  await segment('DESKTOP_CAMERA', '100', fullStart);
  await ingestLiveRecordings(temporary, now);
  assert.equal(await prisma.mediaSegment.count({ where: { examId } }), 4, 'completed segment retries are idempotent');

  const stored = async (filename: string) => {
    const key = `${examId}/${candidate.id}/${filename}`;
    await writeFile(path.join(root, key), filename);
    return key;
  };
  const legacy = await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id, channel: 'DESKTOP_SCREEN',
    objectPath: await stored('legacy-recording.mp4'), startedAt: new Date(+now - 2 * LIVE_RECORDING_RETENTION_MS),
    liveRecordingExpiresAt: new Date(+now - LIVE_RECORDING_RETENTION_MS) } });
  const login = await prisma.mediaSegment.create({ data: { examId, candidateId: candidate.id,
    channel: 'ROOM_VIDEO', sessionId: session.id, objectPath: await stored('login-material.mp4') } });
  const mislabelledEvidence = await reportAlert(new Request('http://localhost/api/client/alerts', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-proctor-session-token': token.token },
    body: JSON.stringify({ sessionId: session.id, type: 'SCREEN_SWITCH', message: marker, evidencePath: login.objectPath }),
  }));
  assert.equal(mislabelledEvidence.status, 403, 'minutes-old clients cannot link their uploaded login videos as live recording evidence');
  assert.equal(await expireLiveRecordings(new Date(+full.liveRecordingExpiresAt! - 1), examId), 4);
  assert.equal((await prisma.mediaSegment.findUniqueOrThrow({ where: { id: full.id } })).deletedAt, null);
  const cutoff = new Date(+now + LIVE_RECORDING_RETENTION_MS);
  assert.equal(await expireLiveRecordings(cutoff, examId), 1);
  assert.ok((await prisma.mediaSegment.findUniqueOrThrow({ where: { id: cache.id } })).deletedAt, 'an abandoned Reaction cannot retain raw video past fifteen days');
  assert.equal(await prisma.reactionSegment.count({ where: { segmentId: cache.id } }), 0);
  assert.deepEqual(await prisma.alert.findUnique({ where: { id: alert.id }, select: { evidencePath: true, evidenceDeletedAt: true } }),
    { evidencePath: null, evidenceDeletedAt: null }, 'expiry releases the direct recording link but keeps the alarm');
  const output = {
    cameraPath: await stored('camera.mp4'), desktopPath: await stored('desktop.mp4'),
    reactionPath: await stored('reaction.mp4'), metadataPath: await stored('metadata.json'),
  };
  const reactionExpiry = new Date(+cacheStart + LIVE_RECORDING_RETENTION_MS);
  await prisma.reaction.update({ where: { id: reaction.id }, data: {
    ...output, status: 'COMPLETE', generationStatus: 'RUNNING', expiresAt: reactionExpiry,
  } });
  assert.equal(await expireReactionRecordings(new Date(+reactionExpiry - 1), examId), 0);
  assert.equal(await expireReactionRecordings(reactionExpiry, examId), 1, 'worker is independent of the recorder lease');
  assert.equal(await expireReactionRecordings(reactionExpiry, examId), 0, 'expiry is idempotent');
  const retired = await prisma.reaction.findUniqueOrThrow({ where: { id: reaction.id } });
  assert.equal(retired.status, 'EXPIRED');
  assert.equal(retired.generationStatus, 'CANCELLED');
  for (const field of Object.keys(output) as (keyof typeof output)[]) assert.equal(retired[field], null);
  await processFileDeletions({ examId });
  for (const row of rows) await assert.rejects(access(path.join(root, row.objectPath)), { code: 'ENOENT' });
  for (const key of [...Object.values(output), legacy.objectPath]) await assert.rejects(access(path.join(root, key)), { code: 'ENOENT' });
  assert.equal(await prisma.mediaSegment.count({ where: { examId, deletedAt: null } }), 1);
  await access(path.join(root, login.objectPath));

  const rollingStart = new Date(+now - 10_000);
  await segment('DESKTOP_CAMERA', '011', rollingStart);
  await segment('DESKTOP_SCREEN', '001', rollingStart);
  await ingestLiveRecordings(temporary, now);
  assert.equal(await prisma.mediaSegment.count({ where: { examId, reactionCache: true, deletedAt: null } }), 2);
  await prisma.alert.create({ data: { examId, candidateId: candidate.id, sessionId: session.id,
    type: 'CAMERA_CAPTURE_LOST', message: marker, createdAt: now } });
  assert.equal(await expireLiveReactionCache(new Date(+now + 120_000), examId), 1);
  assert.equal(await prisma.mediaSegment.count({ where: { examId, reactionCache: true, deletedAt: null } }), 0);
  assert.equal(await prisma.mediaSegment.count({ where: { examId, incidentRecording: true, deletedAt: null } }), 1, 'late incident keeps its cached segment');

  const oldUpload = await upload(new Request('http://localhost/api/client/upload', { method: 'POST',
    headers: { 'x-proctor-session-token': token.token }, body: 'old recording body' }));
  assert.equal(oldUpload.status, 200);
  assert.deepEqual((await oldUpload.json()).data, { discarded: true, reason: 'server_recording' });
  console.log('Server segments, ±30s evidence, Reaction pinning and rolling cleanup, fifteen-day media and output deletion, and login-material isolation verified.');
} finally {
  if (examId) {
    await prisma.reactionSegment.deleteMany({ where: { reaction: { examId } } });
    await prisma.fileDeletionJob.deleteMany({ where: { examId } });
    await prisma.exam.delete({ where: { id: examId } });
  }
  if (root && examId) await rm(path.join(root, examId), { recursive: true, force: true });
  await rm(temporary, { recursive: true, force: true });
  await prisma.$disconnect();
}
