import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSessionToken } from '../src/lib/auth';
import { prisma } from '../src/lib/db';
import { processFileDeletions } from '../src/lib/file-deletion';
import { publicTestExamId } from '../src/lib/public-test';
import { getStorageSettings } from '../src/lib/settings';
import { signedLocalObjectUrl } from '../src/lib/storage';

const database = new URL(process.env.DATABASE_URL || '');
assert.match(database.pathname, /^\/(?:reaction_e2e_exam_delete|proctor_exam_delete_qa)(?:_[a-z0-9]+)?$/);
assert.ok(['localhost', '127.0.0.1'].includes(database.hostname));
const origin = new URL(process.env.EXAM_DELETION_QA_ORIGIN || 'http://127.0.0.1:4080');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));

try {
  const storage = await getStorageSettings();
  assert.equal(storage.provider, 'LOCAL');
  const root = path.resolve(storage.localUploadDir);
  const now = Date.now();
  const marker = randomUUID();
  const owners = await Promise.all(['owner', 'manager', 'room-proctor', 'unrelated'].map(role =>
    prisma.user.create({ data: { username: `exam-deletion-${marker}-${role}` } })));
  const [owner, manager, roomProctor, unrelated] = owners;

  function newExam(name: string) {
    return prisma.exam.create({ data: {
      name, examCode: randomUUID().slice(0, 8), createdById: owner.id,
      platform: 'HYDRO', platformBaseUrl: origin.origin, platformContestId: 'local',
      contestType: 'INDIVIDUAL', rules: '', published: true, saveFullRecording: true, reactionEnabled: true,
      startAt: new Date(now - 60_000), latestStartAt: new Date(now + 600_000), endAt: new Date(now + 3_600_000), durationMinutes: 60,
      candidates: { create: { examNumber: 'A01', name: 'QA', seatNo: 'A01', password: '-' } },
    }, include: { candidates: true } });
  }
  const exam = await newExam('Exam deletion QA');
  const retained = await newExam('Exam deletion sibling QA');
  const [candidate] = exam.candidates;
  const [sibling] = retained.candidates;
  const examId = exam.id;
  const id = candidate.id;
  const room = await prisma.examRoom.create({ data: { examId, name: 'Current exam', proctors: { create: { userId: roomProctor.id } } } });
  await prisma.examAdministrator.create({ data: { examId, userId: manager.id } });
  const login = await prisma.loginRequest.create({ data: { examId, candidateId: id, status: 'APPROVED',
    identityPhotoPath: `${examId}/${id}/identity.jpg` } });
  const session = await prisma.clientSession.create({ data: { examId, candidateId: id, loginRequestId: login.id,
    status: 'IN_EXAM', lastDesktopSeenAt: new Date(), approvedAt: new Date(now - 60_000), startedAt: new Date(now - 60_000) } });
  const closedSession = await prisma.clientSession.create({ data: { examId, candidateId: id, status: 'FINISHED',
    endedAt: new Date(now - 60_000), liveMediaStoppedAt: new Date(now - 55_000), liveMediaRechecked: true } });
  const spool = process.env.LIVE_RECORDING_DIR && path.isAbsolute(process.env.LIVE_RECORDING_DIR)
    ? path.join(process.env.LIVE_RECORDING_DIR, 'live', `${closedSession.id}_DESKTOP_SCREEN`) : null;
  if (spool) {
    await mkdir(path.join(spool, '100'), { recursive: true });
    await writeFile(path.join(spool, '100', 'closed-fragment.mp4'), 'fixture only');
  }
  await prisma.pairingSession.create({ data: { pairCode: `qa-${marker}-recovery`, desktopDeviceId: 'qa', recoverySessionId: session.id, expiresAt: new Date(now + 60_000) } });
  const paired = await prisma.pairingSession.create({ data: { pairCode: `qa-${marker}-shared`, desktopDeviceId: 'qa', expiresAt: new Date(now + 60_000) } });
  await prisma.materialUploadGrant.createMany({ data: [
    { examId, candidateId: id, pairingId: paired.id, deviceId: 'qa', tokenHash: randomUUID(), expiresAt: new Date(now + 60_000) },
    { examId: retained.id, candidateId: sibling.id, pairingId: paired.id, deviceId: 'qa', tokenHash: randomUUID(), expiresAt: new Date(now + 60_000) },
  ] });
  const problem = await prisma.examProblem.create({ data: { examId, order: 0, hydroProblemId: '1', title: 'QA', content: '' } });
  const submission = await prisma.contestSubmission.create({ data: { examId, candidateId: id, problemId: problem.id, lang: '_', code: '',
    answerFile: { create: { name: 'result.txt', content: new Uint8Array([65]) } } } });
  const voice = `${examId}/${id}/voice/voice.mp4`;
  await prisma.voiceMessage.create({ data: { examId, candidateId: id, sessionId: session.id, sender: 'ADMIN', objectPath: voice } });
  const current = `${examId}/${id}/recording.mp4`;
  const shared = `${examId}/${id}/shared.mp4`;
  const orphan = `reactions/${examId}/assets/unbound.png`;
  const reactionPath = `reactions/${examId}/submission/reaction.mp4`;
  const qaPath = `qa/${examId}/${id}/question.webp`;
  const screenPath = `screen-control/${examId}/image.webp`;
  const media = await prisma.mediaSegment.create({ data: { examId, candidateId: id, sessionId: session.id, channel: 'DESKTOP_SCREEN',
    objectPath: current, fullRecording: true } });
  await prisma.mediaSegment.createMany({ data: [
    { examId, candidateId: id, sessionId: session.id, channel: 'DESKTOP_SCREEN', objectPath: shared },
    { examId: retained.id, candidateId: sibling.id, channel: 'DESKTOP_SCREEN', objectPath: shared },
  ] });
  await prisma.alert.create({ data: { examId, candidateId: id, sessionId: session.id, type: 'SCREEN_SWITCH', message: 'QA', evidencePath: current } });
  await prisma.reaction.create({ data: {
    examId, contestId: 'local', submissionId: 'qa-run', teamId: 'qa', teamName: 'QA', candidateId: id,
    problemId: '1', problemLabel: 'A', sourceSubmittedAt: new Date(now), submissionObservedAt: new Date(now),
    windowStart: new Date(now - 1_000), reactionPath, segments: { create: { segmentId: media.id } },
  } });
  await prisma.reactionEvent.create({ data: { examId, type: 'submissions', remoteId: 'qa-run', payloadHash: 'qa' } });
  const qa = await prisma.qaImageAsset.create({ data: { id: randomUUID(), examId, uploaderScope: 'qa', objectPath: qaPath,
    accessKeyHash: 'qa', storage, expiresAt: new Date(now + 60_000) } });
  const group = await prisma.screenControlGroup.create({ data: { examId, name: 'QA',
    images: { create: { name: 'image.webp', objectPath: screenPath, byteSize: 7, width: 1, height: 1, order: 0 } } } });
  await prisma.screenControlDisplay.create({ data: { examId, groupId: group.id, groupName: group.name, startsAt: new Date(now) } });
  await prisma.systemSetting.createMany({ data: [
    { key: `room-login-ip:${examId}:${room.id}`, value: { enabled: true } },
    { key: `qa-message-alias:${marker}`, value: { examId } },
    { key: 'client.desktop-retirement.' + marker, value: { sessionId: session.id } },
    { key: 'platform-export:' + marker, value: { scope: exam.examCode } },
    { key: 'platform-export:' + marker + ':0', value: [{ scope: 'bank' }] },
  ] });
  await prisma.$executeRaw`
    INSERT INTO PlatformSyncItem (id, scope, kind, localId, revision, writer, sequence, hash, payload, updatedAt)
    VALUES (${'exam:' + marker}, ${exam.examCode}, 'EXAM', ${examId}, 0, ${marker}, 1, 'qa', JSON_OBJECT(), CURRENT_TIMESTAMP(3)),
      (${'bank:' + marker}, 'bank', 'BANK', ${retained.id}, 0, ${marker}, 2, 'qa', JSON_OBJECT(), CURRENT_TIMESTAMP(3))
  `;
  await prisma.$executeRaw`
    INSERT INTO PlatformSyncInbox (id, snapshot) VALUES (${marker}, JSON_OBJECT('scope', ${exam.examCode}))
  `;
  const paths = [current, voice, qaPath, screenPath, reactionPath, login.identityPhotoPath!];
  for (const key of [...paths, shared, orphan]) {
    const filename = path.join(root, key);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, 'fixture only');
  }

  const remove = async (target: string, confirm: string, user?: typeof owner) => {
    const response = await fetch(new URL(`/api/exams/${target}`, origin), {
      method: 'DELETE', headers: { origin: origin.origin, 'content-type': 'application/json',
        ...user && { cookie: 'cwnupaa_proctor_session=' + createSessionToken(user) } },
      body: JSON.stringify({ confirmExamId: confirm }),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await remove(examId, examId)).status, 401);
  assert.equal((await remove(examId, retained.id, owner)).status, 400);
  for (const user of [roomProctor, unrelated]) assert.equal((await remove(examId, examId, user)).status, 403);
  const protectedId = await publicTestExamId();
  if (protectedId) {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: 'SUPER_ADMIN' } });
    assert.equal((await remove(protectedId, protectedId, admin)).status, 403);
  }
  assert.ok(await prisma.exam.findUnique({ where: { id: examId } }));
  const deleted = await remove(examId, examId, manager);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body.data, { deleted: true, cleanupPending: true });
  const counts = await Promise.all([
    prisma.exam.count({ where: { id: examId } }), prisma.examRoom.count({ where: { examId } }),
    prisma.candidate.count({ where: { examId } }), prisma.contestSubmission.count({ where: { examId } }),
    prisma.mediaSegment.count({ where: { examId } }), prisma.reaction.count({ where: { examId } }),
    prisma.reactionEvent.count({ where: { examId } }), prisma.voiceMessage.count({ where: { examId } }),
    prisma.materialUploadGrant.count({ where: { examId } }), prisma.qaImageAsset.count({ where: { id: qa.id } }),
    prisma.pairingSession.count({ where: { recoverySessionId: session.id } }),
    prisma.screenControlImage.count({ where: { groupId: group.id } }),
    prisma.systemSetting.count({ where: { OR: [{ key: { endsWith: ':' + marker } }, { key: { endsWith: '.' + marker } },
      { key: { startsWith: `room-login-ip:${examId}:` } }] } }),
  ]);
  assert.ok(counts.every(count => count === 0), JSON.stringify(counts));
  assert.equal(await prisma.contestSubmissionAnswerFile.count({ where: { submissionId: submission.id } }), 0);
  assert.equal(await prisma.exam.count({ where: { id: retained.id } }), 1);
  const [legacy] = await prisma.$queryRaw<Array<{ examItems: bigint; bankItems: bigint; inboxItems: bigint }>>`
    SELECT (SELECT COUNT(*) FROM PlatformSyncItem WHERE id = ${'exam:' + marker}) AS examItems,
      (SELECT COUNT(*) FROM PlatformSyncItem WHERE id = ${'bank:' + marker}) AS bankItems,
      (SELECT COUNT(*) FROM PlatformSyncInbox WHERE id = ${marker}) AS inboxItems
  `;
  assert.deepEqual(legacy, { examItems: 0n, bankItems: 1n, inboxItems: 0n });
  assert.equal(await prisma.systemSetting.count({ where: { key: { startsWith: 'platform-export:' + marker } } }), 0);
  assert.equal(await prisma.materialUploadGrant.count({ where: { examId: retained.id, pairingId: paired.id } }), 1);
  assert.equal((await fetch(new URL(signedLocalObjectUrl(current), origin))).status, 404);
  assert.equal((await fetch(new URL(signedLocalObjectUrl(shared), origin))).status, 200);
  assert.ok(await prisma.fileDeletionJob.findFirst({ where: { examId, kind: 'EXAM_SESSION', objectPath: session.id } }));
  const closedSessionJob = await prisma.fileDeletionJob.findFirstOrThrow({
    where: { examId, kind: 'EXAM_SESSION', objectPath: closedSession.id },
  });
  if (spool) {
    await prisma.fileDeletionJob.update({ where: { id: closedSessionJob.id }, data: { nextAttemptAt: new Date() } });
    await processFileDeletions({ id: closedSessionJob.id }, 1);
    await assert.rejects(access(spool), { code: 'ENOENT' });
  }
  await prisma.fileDeletionJob.updateMany({ where: { examId, kind: 'EXAM_SWEEP' }, data: { nextAttemptAt: new Date() } });
  for (let round = 0; round < 10; round++) {
    await processFileDeletions({ examId, kind: { in: ['MEDIA', 'ORPHAN_MEDIA', 'EXAM_SWEEP'] } }, 30);
    if (!await prisma.fileDeletionJob.count({ where: { examId, kind: { in: ['MEDIA', 'ORPHAN_MEDIA', 'EXAM_SWEEP'] }, completedAt: null } })) break;
    await sleep(100);
  }
  for (const key of [...paths, orphan]) await assert.rejects(access(path.join(root, key)), { code: 'ENOENT' });
  await access(path.join(root, shared));
  console.log('PASS · exam authorization, exact confirmation, active database cascade, Restrict junctions, shared objects, signed file revocation and namespace cleanup');
} finally { await prisma.$disconnect(); }
