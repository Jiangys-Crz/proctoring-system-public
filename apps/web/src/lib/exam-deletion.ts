import { Prisma, type User } from '@prisma/client';
import { AuthError } from './auth';
import { prisma } from './db';
import { notifyContestDisplay } from './contest-display-events';
import { examCleanupIdentifier } from './exam-file-sweep';
import { deletionStorage, examCleanupJob, fileDeletionId, objectHash, processFileDeletions } from './file-deletion';
import { canonicalMediaObjectKey, hasLegacyQaImageReference, referencedMediaObjects } from './media-object-references';
import { isProblemDeletionWriteConflict, pruneDeletedProblemRevisions } from './native-problem-deletion';
import { isPublicTestExam } from './public-test';
import { stopVoiceCallLiveMedia } from './session-live-media';
import { stopTerminalSessionMedia } from './session-media-lifecycle';
import { getStorageSettings, StorageSettingsSchema, type StorageSettings } from './settings';

// A published storage object can outlive the request that started writing it.
// Let admitted uploads settle before checking the now-ownerless namespace.
const fileWriteGraceMs = 2 * 60_000 + 15_000;
const mediaHandshakeGraceMs = 16_000;
const batchSize = 100;

async function queueOwnedFiles(tx: Prisma.TransactionClient, examId: string, userId: string,
  paths: readonly string[], settings: StorageSettings) {
  const storage = deletionStorage(settings);
  const keys = [...new Set(paths.flatMap(value => canonicalMediaObjectKey(value, settings) ?? []))];
  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const batch = keys.slice(offset, offset + batchSize);
    const referred = await referencedMediaObjects(tx, batch, settings);
    const jobs = [];
    for (const key of batch) {
      if (referred.has(key) || key.startsWith('qa/') && await hasLegacyQaImageReference(tx, key)) continue;
      const kind = 'MEDIA';
      jobs.push({ kind, id: fileDeletionId(kind, key, storage), examId, objectPath: key, objectHash: objectHash(key), storage, requestedById: userId });
    }
    if (!jobs.length) continue;
    const inserted = await tx.fileDeletionJob.createMany({ data: jobs, skipDuplicates: true });
    if (inserted.count !== jobs.length) await tx.fileDeletionJob.updateMany({
      where: { id: { in: jobs.map(job => job.id) }, completedAt: { not: null } },
      data: { completedAt: null, claimUntil: null, lastError: null, nextAttemptAt: new Date() },
    });
  }
}

async function ownedPaths(tx: Prisma.TransactionClient, examId: string) {
  const rows = await tx.$queryRaw<Array<{ objectPath: string | null }>>`
    SELECT objectPath FROM MediaSegment WHERE examId = ${examId}
    UNION SELECT objectPath FROM FullRecordingArchive WHERE examId = ${examId}
    UNION SELECT objectPath FROM LiveFrame WHERE examId = ${examId}
    UNION SELECT evidencePath FROM Alert WHERE examId = ${examId}
    UNION SELECT identityPhotoPath FROM LoginRequest WHERE examId = ${examId}
    UNION SELECT roomVideoPath FROM LoginRequest WHERE examId = ${examId}
    UNION SELECT objectPath FROM VoiceMessage WHERE examId = ${examId}
    UNION SELECT image.objectPath FROM ScreenControlImage image
      INNER JOIN ScreenControlGroup grp ON grp.id = image.groupId WHERE grp.examId = ${examId}
    UNION SELECT cameraPath FROM Reaction WHERE examId = ${examId}
    UNION SELECT desktopPath FROM Reaction WHERE examId = ${examId}
    UNION SELECT metadataPath FROM Reaction WHERE examId = ${examId}
    UNION SELECT reactionPath FROM Reaction WHERE examId = ${examId}
    UNION SELECT sourceObjectKey FROM ExamFederationAsset WHERE examId = ${examId}
  `;
  return rows.flatMap(row => row.objectPath ?? []);
}

async function deleteNonCascadingRows(tx: Prisma.TransactionClient, examId: string, examCode: string) {
  // Delete exam-owned recovery and issued pairs. Pending material-only pairs
  // are shared across admission attempts until a login claims them.
  await tx.$executeRaw`
    DELETE pair FROM PairingSession pair
    LEFT JOIN LoginRequest request ON request.id = pair.loginRequestId
    LEFT JOIN ClientSession recovery ON recovery.id = pair.recoverySessionId
    WHERE request.examId = ${examId} OR recovery.examId = ${examId} OR (
      pair.loginRequestId IS NULL AND pair.recoverySessionId IS NULL
      AND EXISTS (SELECT 1 FROM MaterialUploadGrant own WHERE own.pairingId = pair.id AND own.examId = ${examId})
      AND NOT EXISTS (SELECT 1 FROM MaterialUploadGrant other WHERE other.pairingId = pair.id AND other.examId <> ${examId})
    )
  `;
  await tx.$executeRaw`
    DELETE connection FROM LiveWebRtcConnection connection
    INNER JOIN ClientSession session ON session.id = connection.sessionId WHERE session.examId = ${examId}
  `;
  await tx.$executeRaw`
    DELETE setting FROM SystemSetting setting INNER JOIN ClientSession session
      ON BINARY JSON_UNQUOTE(JSON_EXTRACT(setting.value, '$.sessionId')) = BINARY session.id
    WHERE session.examId = ${examId} AND LEFT(setting.\`key\`, 26) = 'client.desktop-retirement.'
  `;
  await tx.$executeRaw`
    DELETE reservation FROM UploadReservation reservation
    INNER JOIN MediaSegment media ON LEFT(reservation.id, CHAR_LENGTH(media.id) + 1) = CONCAT(media.id, ':')
    WHERE media.examId = ${examId} AND media.uploadGrantId IS NOT NULL
  `;
  await tx.$executeRaw`
    DELETE budget FROM UploadBudget budget
    LEFT JOIN ClientSession session ON budget.scope = CONCAT('session:', session.id) AND session.examId = ${examId}
    LEFT JOIN MaterialUploadGrant grantRow ON budget.scope = CONCAT('materials:', grantRow.pairingId, ':', grantRow.candidateId)
      AND grantRow.examId = ${examId}
    WHERE session.id IS NOT NULL OR grantRow.id IS NOT NULL
      OR (LEFT(budget.scope, 6) = 'admin:' AND RIGHT(budget.scope, CHAR_LENGTH(${examId}) + 6) = CONCAT(':exam:', ${examId}))
  `;
  // Retired platform sync used the exam code (not its local ID) as its scope.
  // Bank/global snapshots have independent scopes and must stay available.
  const archiveTables = await tx.$queryRaw<{ name: string }[]>`
    SELECT TABLE_NAME AS name FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('PlatformSyncItem', 'PlatformSyncInbox')
  `;
  if (archiveTables.some(table => table.name === 'PlatformSyncItem')) {
    await tx.$executeRaw`DELETE FROM PlatformSyncItem WHERE scope = ${examCode} AND BINARY scope = BINARY ${examCode}`;
  }
  if (archiveTables.some(table => table.name === 'PlatformSyncInbox')) {
    await tx.$executeRaw`DELETE FROM PlatformSyncInbox WHERE BINARY JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.scope')) = BINARY ${examCode}`;
  }
  const exports = await tx.systemSetting.findMany({ where: {
    key: { startsWith: 'platform-export:' }, value: { path: '$.scope', equals: examCode },
  }, select: { key: true } });
  await tx.systemSetting.deleteMany({ where: { OR: [
    { key: { startsWith: `room-login-ip:${examId}:` } },
    { key: { startsWith: 'qa-message-alias:' }, value: { path: '$.examId', equals: examId } },
    { key: `platform-capture-error:${examId}` },
    { key: { startsWith: `platform-problem-error:${examId}:` } },
    ...exports.flatMap(({ key }) => [{ key }, { key: { startsWith: key + ':' } }]),
  ] } });
  await tx.problemSubmission.deleteMany({ where: { recordExamId: examId } });
  await tx.reactionEvent.deleteMany({ where: { examId } });
  await tx.voiceMessage.deleteMany({ where: { examId } });
  await tx.materialUploadGrant.deleteMany({ where: { examId } });
  await tx.qaImageAsset.deleteMany({ where: { examId } });
  // These junctions point to assets with RESTRICT, so remove those links
  // before the Exam cascade can reach test data or screen groups.
  await tx.reactionSegment.deleteMany({ where: { OR: [{ reaction: { examId } }, { segment: { examId } }] } });
  await tx.screenControlDisplay.deleteMany({ where: { examId } });
}

export async function deleteExam(user: Pick<User, 'id' | 'role'>, examId: string) {
  if (!examCleanupIdentifier.test(examId)) throw new AuthError('考试不存在', 404);
  async function commit() {
    return prisma.$transaction(async tx => {
      // Shared row locks in exam writers and cascades block new data while
      // references, non-FK rows, and the durable storage work are recorded.
      const [exam] = await tx.$queryRaw<Array<{ id: string; examCode: string }>>`
        SELECT id, examCode FROM Exam WHERE id = ${examId} FOR UPDATE`;
      if (!exam || exam.id !== examId) throw new AuthError('考试不存在', 404);
      if (user.role !== 'SUPER_ADMIN' && !await tx.examAdministrator.count({ where: { examId, userId: user.id } })) {
        throw new AuthError('无权删除该考试', 403);
      }
      if (await isPublicTestExam(examId, tx)) throw new AuthError('公开测试考试由系统维护，不能删除', 403);
      const problemRevisions = await tx.$queryRaw<{ id: string }[]>`
        SELECT nativeRevisionId AS id FROM ExamProblem WHERE examId = ${examId} AND nativeRevisionId IS NOT NULL
        UNION SELECT nativeRevisionId AS id FROM ProblemSubmission WHERE recordExamId = ${examId} AND nativeRevisionId IS NOT NULL`;
      // Lock existing sessions before reading parentless voice messages.
      const sessions = await tx.$queryRaw<Array<{ id: string; liveMediaRechecked: boolean | number }>>`
        SELECT id, liveMediaRechecked FROM ClientSession WHERE examId = ${examId} FOR UPDATE`;
      const calls = await tx.voiceCall.findMany({ where: { session: { examId }, OR: [{ status: { not: 'ENDED' } },
        { connections: { some: {} } }] }, select: { id: true } });
      const paths = await ownedPaths(tx, examId);
      const qa = await tx.qaImageAsset.findMany({ where: { examId }, select: { objectPath: true, storage: true } });
      const targets = new Map<string, { settings: StorageSettings; paths: string[] }>();
      const settings = await getStorageSettings(tx);
      function add(storage: StorageSettings, path?: string) {
        const key = JSON.stringify(storage);
        const group = targets.get(key) ?? { settings: storage, paths: [] };
        if (path) group.paths.push(path);
        targets.set(key, group);
      }
      add(settings);
      // Existing signed links keep a local fallback even after selecting S3.
      // Sweep that provider as well if it still contains this exam's bytes.
      if (settings.provider === 'S3') add({ ...settings, provider: 'LOCAL' });
      for (const path of paths) add(settings, path);
      for (const asset of qa) {
        const snapshot = StorageSettingsSchema.safeParse(asset.storage);
        add(snapshot.success ? snapshot.data : settings, asset.objectPath);
      }
      await deleteNonCascadingRows(tx, examId, exam.examCode);
      await tx.exam.delete({ where: { id: examId }, select: { id: true } });
      await pruneDeletedProblemRevisions(tx, problemRevisions.map(({ id }) => id));
      const now = Date.now();
      for (const group of targets.values()) await queueOwnedFiles(tx, examId, user.id, group.paths, group.settings);
      const sessionsToStop = sessions.filter(row => !row.liveMediaRechecked).map(row => row.id);
      const callsToStop = calls.map(row => row.id);
      const runtimeReadyAt = new Date(now + mediaHandshakeGraceMs);
      const jobs = [
        ...sessions.map(({ id, liveMediaRechecked }) => examCleanupJob('EXAM_SESSION', examId, id,
          { rechecked: Boolean(liveMediaRechecked) }, user.id, runtimeReadyAt)),
        ...callsToStop.map(id => examCleanupJob('EXAM_VOICE', examId, id, {}, user.id, runtimeReadyAt)),
        ...[...targets.values()].map(group => examCleanupJob('EXAM_SWEEP', examId, examId,
          deletionStorage(group.settings), user.id, new Date(now + fileWriteGraceMs))),
      ];
      for (let offset = 0; offset < jobs.length; offset += batchSize) {
        await tx.fileDeletionJob.createMany({ data: jobs.slice(offset, offset + batchSize), skipDuplicates: true });
      }
      return { sessionsToStop, callsToStop };
    }, { isolationLevel: 'ReadCommitted', timeout: 90_000 });
  }

  // Client writes already use Prisma's deadlock retry convention. An exam
  // may disappear concurrently, so each retry repeats the full authorization.
  let removed: Awaited<ReturnType<typeof commit>>;
  for (let attempt = 0; ; attempt++) {
    try { removed = await commit(); break; }
    catch (error) {
      if (!isProblemDeletionWriteConflict(error) || attempt >= 2) throw error;
    }
  }
  notifyContestDisplay(examId);
  void stopTerminalSessionMedia(removed.sessionsToStop).catch(() => {});
  void stopVoiceCallLiveMedia(removed.callsToStop).catch(() => {});
  void processFileDeletions({ examId }, 20).catch(() => {});
  return { deleted: true, cleanupPending: true } as const;
}
