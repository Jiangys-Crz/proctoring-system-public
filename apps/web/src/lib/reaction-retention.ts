import { prisma } from './db';
import { Prisma } from '@prisma/client';
import { activeReactionStates, reactionChannels } from './reaction-domain';
import { pinReactionSegments } from './reaction-events';
import { getStorageSettings } from './settings';
import { processFileDeletions } from './file-deletion';
import { incidentAlertsForSegments } from './recording-policy';
import { reactionStoredBytes } from './reaction-storage-budget';
import { expireRecordingSegments, queueExpiredRecordingFiles } from './recording-expiry-storage';
import { withMediaSegmentWrite } from './media-segment-write';

/** Also run in Web, so saved videos expire while the capture worker is offline. */
export async function expireReactionRecordings(now = new Date(), examId?: string) {
  const due: Prisma.ReactionWhereInput = { ...(examId ? { examId } : {}), expiresAt: { lte: now }, status: { not: 'EXPIRED' } };
  const candidates = await prisma.reaction.findMany({
    where: due, orderBy: { expiresAt: 'asc' }, take: 100, select: { id: true, examId: true },
  });
  if (!candidates.length) return 0;
  const settings = await getStorageSettings();
  const byExam = new Map<string, string[]>();
  for (const row of candidates) {
    const list = byExam.get(row.examId);
    if (list) list.push(row.id);
    else byExam.set(row.examId, [row.id]);
  }
  let deleted = 0;
  for (const [owner, candidates] of byExam) {
    deleted += await withMediaSegmentWrite(async tx => {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${owner} FOR UPDATE`;
      const expired = await tx.reaction.findMany({ where: { ...due, examId: owner, id: { in: candidates } },
        select: { id: true, cameraPath: true, desktopPath: true, metadataPath: true, reactionPath: true } });
      if (!expired.length) return 0;
      const ids = expired.map(row => row.id);
      await tx.reactionSegment.deleteMany({ where: { reactionId: { in: ids } } });
      await tx.reaction.updateMany({ where: { id: { in: ids } }, data: {
        status: 'EXPIRED', generationStatus: 'CANCELLED', cameraPath: null, desktopPath: null, metadataPath: null,
        reactionPath: null, outputBytes: 0n, reservedBytes: 0n,
      } });
      await queueExpiredRecordingFiles(tx, owner, expired.flatMap(row => [row.cameraPath, row.desktopPath, row.metadataPath, row.reactionPath]), settings);
      return expired.length;
    });
  }
  return deleted;
}

export async function maintainReactionCache(examId:string, processDeletions = true) {
  const now = new Date();
  await expireReactionRecordings(now, examId);
  const settings = await getStorageSettings();
  await prisma.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
    const exam=await tx.exam.findUniqueOrThrow({where:{id:examId},include:{reactionConfig:true}}); const c=exam.reactionConfig;
    if(!c) return;
    if (!exam.recordingsDeletedAt) {
      // The media worker may import a usable segment after the first capture settled.
      // Recover from that clip once, preserving the original window and verdict.
      const late = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM Reaction r
        WHERE r.examId = ${examId} AND r.status = 'MISSING'
          AND r.expiresAt > ${now} AND r.generationStatus = 'IDLE'
          AND r.cameraPath IS NULL AND r.desktopPath IS NULL AND r.reactionPath IS NULL
          AND EXISTS (
            SELECT 1 FROM MediaSegment m
            WHERE m.examId = r.examId AND m.candidateId = r.candidateId
              AND m.channel IN (${Prisma.join(reactionChannels)}) AND m.deletedAt IS NULL
              AND LEFT(m.id, 7) = 'stream_' AND m.liveRecordingExpiresAt > ${now}
              AND m.receivedAt > r.finalizedAt AND m.endedAt > r.windowStart
              AND m.startedAt < r.windowEnd AND m.durationSeconds > 0
              AND TIMESTAMPADD(MICROSECOND, FLOOR(m.durationSeconds * 1000000), m.startedAt) > r.windowStart
          )
        ORDER BY r.finalizedAt LIMIT 50`;
      if (late.length) await tx.reaction.updateMany({
        where: { id: { in: late.map(row => row.id) }, status: 'MISSING' },
        data: { status: 'TAIL', error: null },
      });
    }
    const active=await tx.reaction.findMany({where:{examId,status:{in:activeReactionStates}},select:{
      id:true,examId:true,candidateId:true,status:true,submissionObservedAt:true,windowStart:true,windowEnd:true,
    }});
    for(const r of active) {
      let windowEnd = r.windowEnd;
      if(r.status==='PENDING' && +now-+r.submissionObservedAt>c.maxPendingSeconds*1000) {
        windowEnd = now;
        await tx.reaction.update({where:{id:r.id},data:{status:'TIMEOUT',error:'JUDGEMENT_TIMEOUT',windowEnd,finalizedAt:now},select:{id:true}});
      }
      await pinReactionSegments(tx,{...r,windowEnd});
    }
    // The live recording worker owns the server-side cache. Retire older
    // uploaded segments here using their original preservation rules.
    const stale = await tx.mediaSegment.findMany({
      where: { examId, id: { not: { startsWith: 'stream_' } }, reactionCache: true, deletedAt: null,
        endedAt: { lt: new Date(+now - c.bufferSeconds * 1000) }, receivedAt: { lt: new Date(+now - 60_000) }, reactionSegments: { none: {} } },
      orderBy: { startedAt: 'asc' }, take: 500,
      select: { id: true, sessionId: true, channel: true, startedAt: true, endedAt: true, objectPath: true },
    });
    const incidents = await incidentAlertsForSegments(tx, exam.saveIncidentRecording && !exam.saveFullRecording ? stale : [], 'first');
    const kept = exam.saveFullRecording ? stale.map(segment => segment.id) : [...incidents.keys()];
    const expired = exam.saveFullRecording ? [] : stale.filter(segment => !incidents.has(segment.id));
    if (kept.length) await tx.mediaSegment.updateMany({ where: { id: { in: kept } }, data: { reactionCache: false } });
    await expireRecordingSegments(tx, examId, expired, now, settings);
    if(await reactionStoredBytes(tx,examId)>c.maxStorageBytes) {
      await tx.reactionConfig.update({where:{examId},data:{lastError:'STORAGE_LIMIT: new cache segments unavailable; protected footage retained'}});
    }
  },{timeout:30000,isolationLevel:'ReadCommitted'});
  if (processDeletions) await processFileDeletions({examId},100);
}
