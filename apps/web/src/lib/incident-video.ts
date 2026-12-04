import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { nodeReadableBody } from './node-readable-body';
import { findIncidentFile, saveIncidentFile, type IncidentFile } from './incident-video-cache';
import os from 'node:os';
import path from 'node:path';
import { coverage } from './reaction-domain';
import { materializeReactionObject, renderReactionTimeline, runMedia } from './reaction-media';
import { createRequestAdmission } from './request-admission';
import { byteRange, rangeRequest } from './s3-media-response';
import type { evidenceWindow } from './evidence-window';

type Timeline = ReturnType<typeof evidenceWindow>;
type Movie = { body: Blob; partial: boolean; retry: boolean };
const acquire = createRequestAdmission(2, 8, 10_000);
const pending = new Map<string, Promise<IncidentFile | null>>();

export function incidentMovieKey(alertId: string, window: Timeline) {
  return createHash('sha256').update(JSON.stringify([alertId, window.windowStart, window.windowEnd,
    window.segments.map(s => [s.id, s.channel, s.objectPath, s.startedAt, s.endedAt, s.estimated])])).digest('hex');
}

export async function renderIncidentMovie(window: Timeline, load = materializeReactionObject): Promise<Movie | null> {
  if (!window.segments.length) return null;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'proctor-incident-'));
  try {
    const inputs = new Map<string, string>();
    const measured = [];
    for (const [i, segment] of window.segments.entries()) {
      const filename = path.join(directory, 'source-' + i);
      try { await load(segment.objectPath, filename); }
      catch { continue; }
      const duration = await runMedia(process.env.FFPROBE_PATH || 'ffprobe', [
        '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm,avi,mpegts,flv,ogg',
        '-select_streams', 'v:0', '-show_entries', 'stream=index:format=duration', '-of', 'json', filename,
      ], 30_000).then(output => {
        const probe = JSON.parse(output);
        // Legacy MediaRecorder WebMs can have frames but no duration header.
        return probe.streams?.length ? Number(probe.format.duration) || (+segment.endedAt - +segment.startedAt) / 1000 : 0;
      }).catch(() => 0);
      if (duration <= 0) continue;
      measured.push({ ...segment, durationSeconds: duration, clockOffsetMs: 0, clockUncertaintyMs: 0 });
      inputs.set(segment.id, filename);
    }
    const report = coverage(measured, window.windowStart, window.windowEnd);
    if (!report.slices.length) return null;
    const render = await renderReactionTimeline(report, (+window.windowEnd - +window.windowStart) / 1000,
      async id => inputs.get(id)!, directory, 'incident');
    if (!render) return null;
    return { body: new Blob([new Uint8Array(await readFile(render.output))], { type: 'video/mp4' }),
      partial: !window.complete || !report.complete || measured.length < window.segments.length,
      retry: measured.length < window.segments.length || report.issues.some(issue => issue.startsWith('SOURCE_UNAVAILABLE') || issue.startsWith('AUDIO_SOURCE_UNAVAILABLE')) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function incidentMovie(id: string, expiresAt: number, key: string, window: Timeline): Promise<IncidentFile | null> {
  const cached = await findIncidentFile(id, expiresAt, key);
  if (cached) return cached;
  const job = pending.get(key);
  if (job) return job;
  const work = (async () => {
    const release = await acquire();
    try {
      const existing = await findIncidentFile(id, expiresAt, key);
      if (existing) return existing;
      const movie = await renderIncidentMovie(window);
      return movie ? saveIncidentFile(id, expiresAt, key, movie) : null;
    } finally { release(); }
  })().finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

export async function incidentMovieResponse(request: Request, movie: IncidentFile, key: string, filename: string, download: boolean) {
  const opened = await open(movie.filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  let streamOwnsFile = false;
  try {
    const stat = await opened.stat();
    const { size } = stat;
    // A previously unreadable object can recover without changing its DB key.
    const etag = '"' + key + '-' + size + '-' + stat.mtimeMs + '"';
    const headers = new Headers({ 'cache-control': 'private, no-store', 'content-type': 'video/mp4', 'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff', 'content-disposition': (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(filename),
      'x-recording-partial': String(movie.partial), etag });
    const ifRange = request.headers.get('if-range');
    const raw = request.method === 'HEAD' || (ifRange && ifRange !== etag) ? null : request.headers.get('range');
    let first = 0, last = size - 1;
    if (raw) {
      const parsed = rangeRequest(raw), range = parsed && byteRange(parsed, size);
      if (!range) { headers.set('content-range', 'bytes */' + size); return new Response(null, { status: 416, headers }); }
      first = range.start; last = range.end;
      headers.set('content-range', 'bytes ' + first + '-' + last + '/' + size);
    }
    headers.set('content-length', String(last - first + 1));
    if (request.method === 'HEAD') return new Response(null, { headers });
    const body = nodeReadableBody(opened.createReadStream({ start: first, end: last, signal: request.signal }));
    streamOwnsFile = true;
    return new Response(body, { status: raw ? 206 : 200, headers });
  } finally { if (!streamOwnsFile) await opened.close(); }
}
