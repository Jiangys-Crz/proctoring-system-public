import type { Prisma } from '@prisma/client';
import { requireUser, AuthError } from '@/lib/auth';
import { candidateRoomScope, getExamAccess, monitorRoomScope } from '@/lib/permissions';
import { fail, ok, options } from '@/lib/http';
import { countFullRecordings, fullRecordingFile, fullRecordingPlayback, fullRecordingSources, fullRecordingZipEntries } from '@/lib/full-recordings';
import { publicObjectUrl } from '@/lib/storage';
import { streamStoredZip } from '@/lib/stored-zip';
import { holdAttachment } from '@/lib/attachment-admission';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';

export const runtime = 'nodejs';
const shared = globalThis as typeof globalThis & { fullRecordingArchiveAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireArchive = shared.fullRecordingArchiveAdmission ??= createRequestAdmission(2, 8, 4000);
const noStore = { 'cache-control': 'private, no-store' };

export async function GET(request: Request) {
  let release: (() => void) | undefined;
  try {
    const user = await requireUser(request);
    const query = new URL(request.url).searchParams;
    const examId = query.get('examId') || '', candidateId = query.get('candidateId') || '', roomId = query.get('roomId') || '';
    const download = query.get('download');
    const segmentId = query.get('segmentId') || '';
    if (!examId || [examId, candidateId, roomId, segmentId].some(value => value.length > 191) || (!download && !candidateId) || (download && segmentId)) return fail('录像范围无效', 400);
    if (download && download !== '1' && download !== 'check') return fail('录像导出模式无效', 400);
    const access = await getExamAccess(user, examId);
    if (!access.accessible) return fail('无权查看该考试录像', 403);
    const candidate: Prisma.CandidateWhereInput = {
      examId,
      ...(!access.manageable ? candidateRoomScope(examId, user.id) : {}),
      ...(candidateId ? { id: candidateId } : {}),
      ...(roomId ? { AND: [roomId === '__unassigned' ? { rooms: { none: { room: { examId } } } } : { rooms: { some: { roomId, room: monitorRoomScope(user, examId) } } }] } : {}),
    };
    if (download === 'check') {
      const segmentCount = await countFullRecordings(examId, candidate);
      return segmentCount ? ok({ segmentCount }, { headers: noStore }) : fail('该范围暂无可导出的完整录像', 404);
    }
    if (download === '1') release = await acquireArchive(request.signal);
    if (segmentId) {
      const file = await fullRecordingFile(examId, candidate, segmentId);
      const url = file ? await publicObjectUrl(file.objectPath) : null;
      return url ? new Response(null, { status: 302, headers: { ...noStore, location: url } }) : fail('该录像片段已过期或无法访问', 404);
    }
    const sources = await fullRecordingSources(examId, candidate);
    if (!download) return ok(fullRecordingPlayback(sources), { headers: noStore });
    if (!sources.length) return fail('该范围暂无可导出的完整录像', 404);
    const entries = await fullRecordingZipEntries(sources);
    if (!entries.length) return fail('该范围暂无可导出的完整录像', 404);
    const response = new Response(streamStoredZip(entries, request.signal), { headers: {
      ...noStore,
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="recordings-${new Date().toISOString().slice(0, 10)}.zip"`,
      'x-content-type-options': 'nosniff',
    } });
    const held = holdAttachment(response, request.signal, release!, 90_000, 'idle');
    release = undefined;
    return held;
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (isRequestAdmissionError(error)) return fail('录像导出繁忙，请稍后重试', 503);
    return fail('录像暂不可用，请刷新后重试', 500);
  } finally { release?.(); }
}

export const OPTIONS = options;
