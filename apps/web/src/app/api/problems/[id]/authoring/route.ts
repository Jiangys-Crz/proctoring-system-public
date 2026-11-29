import { z } from 'zod';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, options, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { NativeProblemError, problemConfig, updateNativeProblem } from '@/lib/native-problems';
import { hydroPidPattern, importedObjectiveDraft } from '@/lib/native-problem-package';
import { validateProblemDraft, type ProblemDraft } from '@/lib/problem-authoring';

const Edit = z.object({
  revisionId: z.string().max(64).optional(),
  draft: z.unknown().optional(),
  title: z.string().trim().min(1).max(255).optional(),
  content: z.string().max(2 * 1024 * 1024).optional(),
  pid: z.string().trim().max(100).refine(pid => !pid || hydroPidPattern.test(pid), '题号格式无效').optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
  difficulty: z.number().int().min(0).max(10).optional(),
});
type Context = { params: Promise<{ id: string }> };

function editError(error: unknown) {
  if (error instanceof AuthError || error instanceof NativeProblemError) return fail(error.message, error.status);
  if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
  return fail(toErrorMessage(error), 500);
}

export async function GET(_request: Request, context: Context) {
  try {
    await requireSuperAdmin();
    const { id } = await context.params;
    const parsed = Number(id);
    if (!/^[1-9]\d{0,9}$/.test(id) || parsed > 2_147_483_647) return fail('题目不存在', 404);
    const problem = await prisma.nativeProblem.findFirst({ where: { id: parsed, archivedAt: null } });
    if (!problem?.revisionId) return fail('题目不存在', 404);
    const revision = await prisma.nativeProblemRevision.findUniqueOrThrow({ where: { id: problem.revisionId }, select: { draft: true, content: true, config: true } });
    const draft = revision.draft ?? importedObjectiveDraft(problem.title, revision.content, problemConfig(revision.config)) ?? null;
    return ok({ id, revisionId: problem.revisionId, title: problem.title, pid: problem.pid || '', tags: problem.tags,
      difficulty: problem.difficulty, content: revision.content, draft }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return editError(error); }
}

export async function PATCH(request: Request, context: Context) {
  try {
    await requireSuperAdmin(request);
    const { id } = await context.params;
    const changes = await parseBody(request, Edit, 8 * 1024 * 1024);
    if (changes.draft !== undefined) {
      const issues = validateProblemDraft(changes.draft);
      if (issues.length) return fail(issues[0].message, 400, { issues });
      if (Buffer.byteLength(JSON.stringify(changes.draft)) > 6 * 1024 * 1024) return fail('题目及测试数据总量不能超过 6 MiB');
    }
    return ok(await updateNativeProblem(id, { ...changes, draft: changes.draft as ProblemDraft | undefined }));
  } catch (error) { return editError(error); }
}

export const OPTIONS = options;
