import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { fail, ok, options, parseBody, RequestParseError } from '@/lib/http';
import { getNativeJudgeSettings, NativeJudgeSettingsError, SaveNativeJudgeNodesSchema, saveNativeJudgeSettings } from '@/lib/native-judge-settings';
import { nativeJudgeNodeStatus } from '@/lib/native-judge-node';
import { triggerDeferredJudge } from '@/lib/deferred-judge';

function respond(settings: Awaited<ReturnType<typeof getNativeJudgeSettings>>) {
  return ok({ ...settings, nodes: settings.nodes.map(nativeJudgeNodeStatus) }, { headers: { 'Cache-Control': 'no-store' } });
}

function routeError(error: unknown) {
  if (error instanceof AuthError || error instanceof NativeJudgeSettingsError) return fail(error.message, error.status);
  if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
  return fail('判题节点配置暂不可用', 500);
}

export async function GET() {
  try {
    await requireSuperAdmin();
    return respond(await getNativeJudgeSettings());
  } catch (error) { return routeError(error); }
}

export async function PUT(request: Request) {
  try {
    await requireSuperAdmin(request);
    const settings = await saveNativeJudgeSettings(await parseBody(request, SaveNativeJudgeNodesSchema, 96 * 1024));
    void triggerDeferredJudge();
    return respond(settings);
  } catch (error) { return routeError(error); }
}

export function OPTIONS() {
  const response = options();
  response.headers.set('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
  return response;
}
