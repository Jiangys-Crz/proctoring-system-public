import { fail, ok, options } from '@/lib/http';
import { prepareReactionExport } from '@/lib/reaction-export';
import { streamReactionZip } from '@/lib/reaction-export-zip';
import { holdAttachment } from '@/lib/attachment-admission';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';
import { reactionRouteError, requireReactionAdmin } from '../_shared';

export const runtime = 'nodejs';

const shared = globalThis as typeof globalThis & { reactionArchiveAdmission?: ReturnType<typeof createRequestAdmission> };
const acquireArchive = shared.reactionArchiveAdmission ??= createRequestAdmission(2, 8, 4000);

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  let release: (() => void) | undefined;
  try {
    const { id } = await context.params;
    await requireReactionAdmin(id);
    release = await acquireArchive(request.signal);
    const entries = await prepareReactionExport(id, request.signal);
    if (new URL(request.url).searchParams.get('check') === '1') return ok({ generatedCount: entries.length, invalidSubmissionIds: 0 }, { headers: { 'cache-control': 'private, no-store' } });
    const response = new Response(streamReactionZip(entries, request.signal), { headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="reactions-${new Date().toISOString().slice(0, 10)}.zip"`,
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff'
    } });
    const held = holdAttachment(response, request.signal, release, 90_000, 'idle');
    release = undefined;
    return held;
  } catch (error) {
    if (!isRequestAdmissionError(error)) return reactionRouteError(error);
    const response = fail('录像导出繁忙，请稍后重试', 503);
    response.headers.set('Retry-After', '4');
    return response;
  } finally { release?.(); }
}

export const OPTIONS = options;
