import { getPublishedArtifact } from '@/lib/desktop-releases';
import { desktopDownload } from '@/lib/desktop-download';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const shared = globalThis as typeof globalThis & { desktopFileAdmission?: ReturnType<typeof createRequestAdmission> };
const acquire = shared.desktopFileAdmission ??= createRequestAdmission(8, 64, 3000);

export async function GET(request: Request, { params }: { params: Promise<{ filename: string }> }) {
  let release: (() => void) | undefined;
  try {
    release = await acquire(request.signal);
    const asset = await getPublishedArtifact((await params).filename);
    if (!asset) return new Response('Not found', { status: 404 });
    return await desktopDownload(request, asset);
  } catch (error) {
    if (!isRequestAdmissionError(error)) throw error;
    return new Response('Downloads busy', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' } });
  } finally { release?.(); }
}

export const HEAD = GET;
