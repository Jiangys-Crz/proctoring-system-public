import { getPublishedArtifact } from '@/lib/desktop-release-file';
import { desktopDownload } from '@/lib/desktop-download';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import type { NextApiRequest, NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';

export const config = { api: { bodyParser: false, responseLimit: false } };

const shared = globalThis as typeof globalThis & { desktopFileAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.desktopFileAdmission ??= createRequestAdmission(8, 64, 3000);

export async function publishedDesktopDownload(request: Request, filename: string) {
  let release: (() => void) | undefined;
  try {
    release = await acquire(request.signal);
    const asset = await getPublishedArtifact(filename);
    if (!asset) return new Response('Not found', { status: 404 });
    return await desktopDownload(request, asset);
  } catch (error) {
    if (!isRequestAdmissionError(error)) throw error;
    return new Response('Downloads busy', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' } });
  } finally { release?.(); }
}

// Next's App Router strips Content-Length from streamed responses. The native
// response preserves the measured file size used by already-installed clients.
export default async function download(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).end();
    return;
  }
  const controller = new AbortController();
  const disconnect = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  try {
    const headers = new Headers();
    for (const name of ['range', 'if-range', 'if-none-match']) {
      const value = req.headers[name];
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(',') : value);
    }
    const request = new Request('http://localhost', { method: req.method, headers, signal: controller.signal });
    const filename = typeof req.query.filename === 'string' ? req.query.filename : '';
    const result = await publishedDesktopDownload(request, filename);
    if (controller.signal.aborted) {
      await result.body?.cancel();
      return;
    }
    res.statusCode = result.status;
    result.headers.forEach((value, name) => res.setHeader(name, value));
    if (req.method === 'HEAD' || !result.body) {
      await result.body?.cancel();
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(result.body as NodeReadableStream<Uint8Array>), res, { signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    res.off('close', disconnect);
  }
}
