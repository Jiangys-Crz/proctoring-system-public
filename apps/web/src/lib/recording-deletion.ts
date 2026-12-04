import { z } from 'zod';
import type { User } from '@prisma/client';
import { prisma } from './db';
import { AuthError } from './auth';
import { canManageExam } from './permissions';
import { getStorageSettings } from './settings';
import { deletionStorage, objectHash, fileDeletionId } from './file-deletion';
import { evidenceChannel, EVIDENCE_WINDOW_MS, LEGACY_SEGMENT_MS } from './evidence-window';
import { canonicalMediaObjectKey, referencedMediaObjects } from './media-object-references';

export const DeleteRecordingsSchema = z.union([
  z.object({ examIds: z.array(z.string().min(1)).min(1).max(20) }).strict(),
  z.object({ alertIds: z.array(z.string().min(1)).min(1).max(100) }).strict()
]);
export const RECORDING_CHANNELS = ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA', 'EVIDENCE_CLIP'] as const;
export async function deleteRecordings(user: Pick<User, 'id' | 'role'>, input: z.infer<typeof DeleteRecordingsSchema>) {
  const wholeExam = 'examIds' in input;
  const alerts = wholeExam ? [] : await prisma.alert.findMany({ where: { id: { in: input.alertIds } } });
  if (!wholeExam && new Set(alerts.map(a => a.id)).size !== new Set(input.alertIds).size) throw new AuthError('录像记录不存在', 404);
  const examIds = [...new Set(wholeExam ? input.examIds : alerts.map(a => a.examId))].sort();
  for (const id of examIds) if (!await canManageExam(user, id)) throw new AuthError('只有比赛管理员可以删除本场考试录像', 403);
  const settings = await getStorageSettings();
  const storage = deletionStorage(settings);
  const objectKey = (value: string | null) => value ? canonicalMediaObjectKey(value, settings) : null;
  return prisma.$transaction(async tx => {
    for (const id of examIds) {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${id} FOR UPDATE`;
      const exam = await tx.exam.findUnique({ where: { id } });
      if (!exam) throw new AuthError('考试不存在', 404);
      if (!await canManageExam(user, id, tx)) throw new AuthError('比赛管理权限已变化，请刷新页面', 403);
      if (exam.endAt > new Date()) throw new AuthError('考试尚未结束，不能删除监考录像', 409);
      if (await tx.reaction.count({where:{examId:id,status:{not:'EXPIRED'}}})) throw new AuthError('录像受 Reaction 引用保护，请先等待配置的保留期结束',409);
    }
    const selectedWhere = wholeExam ? { examId: { in: examIds } } : { id: { in: input.alertIds } };
    const selected = await tx.alert.findMany({ where: selectedWhere });
    const selectedIds = new Set(selected.map(a => a.id));
    const paths = new Set(selected.filter(a => !a.evidenceDeletedAt).map(a => objectKey(a.evidencePath)).filter(key => key !== null));
    const segments = await tx.mediaSegment.findMany({ where: { examId: { in: examIds }, deletedAt: null,
      channel: { in: [...RECORDING_CHANNELS] } } });
    const remaining = wholeExam ? [] : await tx.alert.findMany({ where: { examId: { in: examIds }, evidenceDeletedAt: null, id: { notIn: [...selectedIds] } } });
    const overlaps = (a: typeof selected[number], s: typeof segments[number]) => a.sessionId && a.sessionId === s.sessionId
      && evidenceChannel(a.type, a) === s.channel && s.startedAt.getTime() < a.createdAt.getTime() + EVIDENCE_WINDOW_MS
      && (s.endedAt?.getTime() ?? s.startedAt.getTime() + LEGACY_SEGMENT_MS) > a.createdAt.getTime() - EVIDENCE_WINDOW_MS;
    const doomed = segments.filter(s => {
      if (wholeExam) return true;
      if (s.fullRecording) return false;
      const key = objectKey(s.objectPath);
      return (key && paths.has(key) || selected.some(a => overlaps(a, s)))
        && !remaining.some(a => (key && objectKey(a.evidencePath) === key) || overlaps(a, s));
    });
    const now = new Date();
    await tx.alert.updateMany({ where: { ...selectedWhere, evidenceDeletedAt: null }, data: { evidenceDeletedAt: now, evidencePath: null } });
    await tx.mediaSegment.updateMany({ where: wholeExam ? { examId: { in: examIds }, channel: { in: [...RECORDING_CHANNELS] }, deletedAt: null } : { id: { in: doomed.map(s => s.id) }, deletedAt: null }, data: { deletedAt: now } });
    if (wholeExam) await tx.exam.updateMany({ where: { id: { in: examIds }, recordingsDeletedAt: null }, data: { recordingsDeletedAt: now } });
    const pathExamIds = new Map<string, string>();
    const archives = wholeExam ? await tx.fullRecordingArchive.findMany({
      where: { examId: { in: examIds } }, select: { objectPath: true, examId: true },
    }) : [];
    if (archives.length) {
      await tx.fullRecordingArchive.deleteMany({ where: { examId: { in: examIds } } });
      for (const { objectPath, examId } of archives) { paths.add(objectPath); pathExamIds.set(objectPath, examId); }
    }
    for (const alert of selected) {
      const key = objectKey(alert.evidencePath);
      if (key) pathExamIds.set(key, alert.examId);
    }
    for (const segment of doomed) {
      const key = objectKey(segment.objectPath);
      if (key) { paths.add(key); pathExamIds.set(key, segment.examId); }
    }
    let files = 0;
    const keys = [...paths];
    for (let offset = 0; offset < keys.length; offset += 100) {
      const batch = keys.slice(offset, offset + 100);
      const [referenced, previous] = await Promise.all([
        referencedMediaObjects(tx, batch, settings),
        tx.fileDeletionJob.findMany({ where: { kind: 'MEDIA', objectHash: { in: batch.map(objectHash) } }, select: { objectHash: true } })
      ]);
      const queued = new Set(previous.map(r => r.objectHash));
      const jobs = batch.filter(key => !referenced.has(key) && !queued.has(objectHash(key))).map(key => ({
        id: fileDeletionId('MEDIA', key, storage), kind: 'MEDIA', examId: pathExamIds.get(key),
        objectPath: key, objectHash: objectHash(key), storage, requestedById: user.id
      }));
      if (jobs.length) files += (await tx.fileDeletionJob.createMany({ data: jobs, skipDuplicates: true })).count;
    }
    return { recordings: doomed.length + archives.length, files, examIds };
  }, { timeout: 60_000, isolationLevel: 'ReadCommitted' });
}
