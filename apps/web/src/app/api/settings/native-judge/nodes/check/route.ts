import { z } from 'zod';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { fail, ok, options, parseBody, RequestParseError } from '@/lib/http';
import { getNativeJudgeSettings, NativeJudgeNodeId } from '@/lib/native-judge-settings';
import { probeNativeJudgeNode } from '@/lib/native-judge-node';
import { createRequestAdmission, isRequestAdmissionError } from '@/lib/request-admission';

const Check = z.object({ id: NativeJudgeNodeId });
const admit = createRequestAdmission(8, 16, 2500);

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    await requireSuperAdmin(request);
    release = await admit(request.signal);
    const input = await parseBody(request, Check, 2048);
    const node = (await getNativeJudgeSettings()).nodes.find(item => item.id === input.id);
    if (!node) return fail('判题节点不存在', 404);
    return ok({ id: node.id, health: await probeNativeJudgeNode(node, true) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) return fail('已有多个节点正在检查，请稍后重试', 503);
    return fail('判题节点状态暂不可用', 500);
  } finally { release?.(); }
}
export const OPTIONS = options;
