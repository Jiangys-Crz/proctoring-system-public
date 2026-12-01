import { z } from 'zod';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { fail, ok, options, parseBody, RequestParseError } from '@/lib/http';
import { consumeRateLimit, UploadSecurityError } from '@/lib/upload-security';
import { getReactionBrandingView, selectDefaultOrganizationLogo, syncOrganizationCatalog } from '@/lib/reaction-branding';

const headers = { 'cache-control': 'private, no-store' };
function brandingError(error: unknown) {
  if (error instanceof AuthError || error instanceof UploadSecurityError) return fail(error.message, error.status);
  if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
  return fail('组织目录暂时不可用，请稍后重试', 502);
}

export async function GET() {
  try { await requireSuperAdmin(); return ok(await getReactionBrandingView(), { headers }); }
  catch (error) { return brandingError(error); }
}
export async function POST(request: Request) {
  try {
    const user = await requireSuperAdmin(request);
    if (!request.headers.get('content-type')?.startsWith('application/json')) return fail('组织 LOGO 由协会官网同步', 415);
    await parseBody(request, z.object({}).strict(), 1024);
    await consumeRateLimit('association-organization-sync:' + user.id, 5);
    await syncOrganizationCatalog(user.id);
    return ok(await getReactionBrandingView(), { headers });
  } catch (error) { return brandingError(error); }
}
export async function PATCH(request: Request) {
  try {
    await requireSuperAdmin(request);
    const { defaultLogoId } = await parseBody(request, z.object({ defaultLogoId: z.string().cuid().nullable() }).strict(), 1024);
    await selectDefaultOrganizationLogo(defaultLogoId);
    return ok(await getReactionBrandingView(), { headers });
  } catch (error) { return brandingError(error); }
}
export const OPTIONS = options;
