import { z } from 'zod';
import { AuthError, requireUser } from '@/lib/auth';
import { getExamAccess } from '@/lib/permissions';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { admittedMonitorRead } from '@/lib/heavy-read-admission';
import { acknowledgeCandidateAlerts, listCandidateAlerts, listMonitorAlertPeople, monitorAlertDetail } from '@/lib/monitor-alert-people';

type Context = { params: Promise<{ id: string }> };
type Scope = Parameters<typeof listMonitorAlertPeople>[0];
const id = z.string().min(1).max(191);
const query = z.object({ candidateId: id.optional(), alertId: id.optional(), roomId: id.optional(), view: z.enum(['segments', 'playback']).default('segments'), status: z.enum(['pending', 'all']).default('pending'),
  page: z.coerce.number().int().min(1).max(10_000_000).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(25) });
const batch = z.object({ candidateId: id, ids: z.array(id).min(1).max(100) });

async function withScope(request: Request, context: Context, operation: (scope: Scope) => Promise<Response>) {
  try {
    const user = await requireUser(request);
    const { id: examId } = await context.params;
    const { manageable, accessible } = await getExamAccess(user, examId);
    if (!accessible) return fail('无权查看该考试', 403);
    return await operation({ examId, userId: user.id, manageable });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400);
    return fail(toErrorMessage(error), 500);
  }
}

export function GET(request: Request, context: Context) {
  return admittedMonitorRead(request, () => withScope(request, context, async scope => {
    const params = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!params.success) return fail('筛选或分页参数无效', 400);
    const { roomId, candidateId, alertId, view, ...filters } = params.data;
    if (alertId) {
      if (!candidateId) return fail('请选择考生', 400);
      const result = await monitorAlertDetail({ ...scope, roomId }, candidateId, alertId, view);
      return result ? ok(result) : fail('异常记录不存在或无权查看', 404);
    }
    if (!candidateId) return ok(await listMonitorAlertPeople({ ...scope, roomId }, filters));
    const result = await listCandidateAlerts({ ...scope, roomId }, candidateId, filters);
    return result ? ok(result) : fail('考生不存在或无权查看', 404);
  }));
}

export function POST(request: Request, context: Context) {
  return withScope(request, context, async scope => {
    const { candidateId, ids } = await parseBody(request, batch, 32 * 1024);
    const result = await acknowledgeCandidateAlerts(scope, candidateId, [...new Set(ids)]);
    return result ? ok(result) : fail('异常记录不存在或无权处理', 404);
  });
}

export const OPTIONS = options;
