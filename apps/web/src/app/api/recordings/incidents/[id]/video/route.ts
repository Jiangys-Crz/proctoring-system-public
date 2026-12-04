import { AuthError, requireUser } from '@/lib/auth';
import { storedAlertEvidence, incidentSourceKey, legacyIncidentKeys } from '@/lib/alert-evidence';
import { prisma } from '@/lib/db';
import { fail } from '@/lib/http';
import { removeEarlierIncidentVersions } from '@/lib/incident-video-cache';
import { incidentMovie, incidentMovieKey, incidentMovieResponse } from '@/lib/incident-video';
import { monitorCandidateScope } from '@/lib/permissions';
import { RECORDING_RETENTION_MS } from '@/lib/recording-retention-policy';
import { isRequestAdmissionError } from '@/lib/request-admission';
import { getStorageSettings } from '@/lib/settings';
import { signedLocalObjectUrl } from '@/lib/storage';
import { GET as readStoredFile } from '@/app/api/uploads/file/[...key]/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };
type User = NonNullable<Awaited<ReturnType<typeof requireUser>>>;

async function loadIncident(id: string, user: User) {
  const scope = await monitorCandidateScope(user);
  const alert = await prisma.alert.findFirst({ where: { id, evidenceDeletedAt: null, createdAt: { gt: new Date(Date.now() - RECORDING_RETENTION_MS) },
    candidate: { is: scope }, exam: { recordingsDeletedAt: null } },
    select: { id: true, examId: true, sessionId: true, candidateId: true, createdAt: true, type: true, message: true, evidencePath: true,
      candidate: { select: { examId: true } } } });
  if (!alert?.candidateId || alert.examId !== alert.candidate?.examId) return null;
  const owner = { candidateId: alert.candidateId, examId: alert.examId };
  const window = (await storedAlertEvidence([alert], owner)).get(id)!;
  const storage = await getStorageSettings();
  window.segments = window.segments.flatMap(segment => {
    const key = incidentSourceKey(segment.objectPath, owner, storage);
    return key ? [{ ...segment, objectPath: key }] : [];
  });
  const legacyKey = !window.segments.length && alert.evidencePath ? (await legacyIncidentKeys([alert], storage)).get(id) : null;
  return { window, expiresAt: +alert.createdAt + RECORDING_RETENTION_MS, legacyKey };
}

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!/^[A-Za-z0-9_-]{1,191}$/.test(id)) return fail('异常录像不存在', 404);
    const data = await loadIncident(id, user);
    if (!data) return fail('异常录像不存在或无权访问', 404);
    const { window, legacyKey } = data;
    const download = new URL(request.url).searchParams.get('download') === '1';
    if (window.pending || +window.windowEnd > Date.now()) return fail('异常录像仍在收集中', 425);
    if (!window.segments.length) {
      // Older uploads may pin a video directly without source timestamps. Only
      // forward that original when there is no segment record to align or expire.
      if (!legacyKey) return fail('该异常没有可用录像', 404);
      const signed = signedLocalObjectUrl(legacyKey);
      const response = await readStoredFile(new Request(new URL(signed, request.url), { method: request.method, headers: request.headers, signal: request.signal }),
        { params: Promise.resolve({ key: legacyKey.split('/') }) });
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'private, no-store');
      if (download) headers.set('content-disposition', 'attachment; filename="incident-' + id + '.' + legacyKey.split('.').pop() + '"');
      return new Response(response.body, { status: response.status, headers });
    }
    const key = incidentMovieKey(id, window);
    const movie = await incidentMovie(id, data.expiresAt, key, window);
    if (!movie) return fail('该异常没有可解码的视频画面', 422);
    // Recheck first renders too: a proctor's room or its sources can be removed
    // while the encoder is working. Never send cached bytes for stale evidence.
    const checkedAt = Date.now();
    const current = await loadIncident(id, user);
    if (!current || incidentMovieKey(id, current.window) !== key) return fail('录像已变更，请刷新后重试', 409);
    await removeEarlierIncidentVersions(id, movie.filename, checkedAt);
    return await incidentMovieResponse(request, movie, key, 'incident-' + id + '.mp4', download);
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (isRequestAdmissionError(error)) return fail('录像合成繁忙，请稍后再试', 503);
    return fail('暂时无法读取或合成异常录像，请稍后重试', 503);
  }
}

export const HEAD = GET;
