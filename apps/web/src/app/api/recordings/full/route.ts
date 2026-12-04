import type { Prisma } from '@prisma/client';
import { requireUser, AuthError } from '@/lib/auth';
import { candidateRoomScope, getExamAccess, monitorRoomScope } from '@/lib/permissions';
import { fail, ok, options } from '@/lib/http';
import { fullRecordingTracks } from '@/lib/full-recording-archive';
import { fullRecordingArchiveFile, fullRecordingFile, fullRecordingFilename, fullRecordingPlayback, fullRecordingPreview, fullRecordingResponse, fullRecordingZipEntries } from '@/lib/full-recordings';
import { streamStoredZip } from '@/lib/stored-zip';
import { admittedAttachment, holdAttachment } from '@/lib/attachment-admission';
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
    const trackId = query.get('trackId') || '', segmentId = query.get('segmentId') || '';
    const download = query.get('download'), preview = query.get('preview') === '1';
    if (!examId || [examId, candidateId, roomId, segmentId, trackId].some(value => value.length > 191)
      || (!candidateId && (!download || trackId || segmentId)) || (segmentId && (trackId || download || preview))
      || (preview && (!trackId || download)) || (download !== null && download !== '1' && download !== 'check')) return fail('录像范围无效', 400);
    const access = await getExamAccess(user, examId);
    if (!access.accessible) return fail('无权查看该考试录像', 403);
    const candidate: Prisma.CandidateWhereInput = {
      examId,
      ...(!access.manageable ? candidateRoomScope(examId, user.id) : {}),
      ...(candidateId ? { id: candidateId } : {}),
      ...(roomId ? { AND: [roomId === '__unassigned' ? { rooms: { none: { room: { examId } } } } : { rooms: { some: { roomId, room: monitorRoomScope(user, examId) } } }] } : {}),
    };
    if (segmentId) {
      const file = await fullRecordingFile(examId, candidate, segmentId);
      return file ? await admittedAttachment(request, () => fullRecordingResponse(request, file, false)) : fail('该录像片段已过期或无法访问', 404);
    }
    // Seeking an already published MP4 only needs its authorized archive row,
    // including while late footage is being incorporated into the next version.
    if (trackId && !download && !preview) {
      const file = await fullRecordingArchiveFile(examId, candidate, trackId);
      return file ? await admittedAttachment(request, () => fullRecordingResponse(request, file, true)) : fail('该录像尚未归档、已过期或无法访问', 404);
    }
    const tracks = await fullRecordingTracks(examId, candidate);
    const selected = trackId ? tracks.filter(track => track.id === trackId) : tracks;
    if (trackId && !selected.length) return fail('该录像已过期或无法访问', 404);
    if (preview) {
      const track = selected[0];
      return ok({ ...fullRecordingPlayback(track), segments: track.ready ? [] : await fullRecordingPreview(track, candidate) }, { headers: noStore });
    }
    if (!download && !trackId) return ok(tracks.map(fullRecordingPlayback), { headers: noStore });
    if (!selected.length) return fail('该范围暂无可导出的完整录像', 404);
    if (selected.some(track => !track.ready || !track.objectPath)) return fail('录像仍在录制或归档中，请在归档完成后下载。', 409);
    if (download === 'check') return ok({ trackCount: selected.length, format: candidateId && selected.length === 1 ? 'mp4' : 'zip' }, { headers: noStore });
    if (candidateId && selected.length === 1) {
      const track = selected[0];
      return await admittedAttachment(request, () => fullRecordingResponse(request, track, true, download ? fullRecordingFilename(track) : undefined));
    }
    if (request.method === 'HEAD') return new Response(null, { headers: { ...noStore, 'content-type': 'application/zip' } });
    release = await acquireArchive(request.signal);
    const entries = await fullRecordingZipEntries(selected);
    const response = new Response(streamStoredZip(entries, request.signal), { headers: {
      ...noStore, 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="recordings-' + new Date().toISOString().slice(0, 10) + '.zip"',
      'x-content-type-options': 'nosniff',
    } });
    const held = holdAttachment(response, request.signal, release, 90_000, 'idle');
    release = undefined;
    return held;
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (isRequestAdmissionError(error)) return fail('录像导出繁忙，请稍后重试', 503);
    return fail('录像暂不可用，请刷新后重试', 500);
  } finally { release?.(); }
}

export const HEAD = GET;
export const OPTIONS = options;
