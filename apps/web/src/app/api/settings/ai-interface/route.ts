import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { AiGradingSettingsInput, getAiGradingSettingsView, saveAiGradingSettings } from '@/lib/ai-grading-settings';
import { fail, ok, parseBody, RequestParseError } from '@/lib/http';
import { isTrustedMutationOrigin } from '@/lib/request-origin';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  try {
    await requireSuperAdmin(request);
    return ok(await getAiGradingSettingsView(), { headers });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail('读取 AI 接口设置失败', 500);
  }
}

export async function PUT(request: Request) {
  try {
    await requireSuperAdmin(request);
    if (!isTrustedMutationOrigin(request)) return fail('请求来源无效', 403);
    const input = await parseBody(request, AiGradingSettingsInput, 12 * 1024);
    return ok(await saveAiGradingSettings(input), { headers });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail('请检查 API 基础地址、模型 ID 和密钥格式', 400);
    return fail('保存 AI 接口设置失败', 500);
  }
}
