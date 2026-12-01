import { fail, ok, options } from '@/lib/http';
import { listReactionLogos } from '@/lib/reaction-logo-library';
import { reactionRouteError, requireReactionAdmin } from '../_shared';

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params; await requireReactionAdmin(id);
    return ok(await listReactionLogos(id), { headers: { 'cache-control': 'private, no-store' } });
  } catch (error) { return reactionRouteError(error); }
}
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params; await requireReactionAdmin(id, request);
    return fail('组织 LOGO 由协会官网同步，请在「系统设置 → 组织管理」查看', 410);
  } catch (error) { return reactionRouteError(error); }
}
export const PATCH = POST;
export const DELETE = POST;
export const OPTIONS = options;
