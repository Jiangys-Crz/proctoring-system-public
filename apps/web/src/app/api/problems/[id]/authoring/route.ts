import { z } from 'zod';
import { AuthError, requireSuperAdmin } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { fail, ok, options, RequestParseError, toErrorMessage } from '@/lib/http';
import { nativeProblemRevisionFile, NativeProblemError, problemConfig, updateNativeProblem } from '@/lib/native-problems';
import { hydroPidPattern, importedObjectiveDraft } from '@/lib/native-problem-package';
import { compileProblemDraft, validateProblemDraft, type ProblemDraft } from '@/lib/problem-authoring';
import { acquireProblemAuthoring, AuthoringImagesSchema, authoringImageFiles } from '@/lib/problem-authoring-images';
import { isProblemConfigFile, problemConfigYaml, readProblemIni } from '@/lib/native-problem-config';
import { JudgeAuthoringSchema, parseProblemAuthoringRequest } from '@/lib/problem-authoring-request';
import { isRequestAdmissionError } from '@/lib/request-admission';
import { UploadSecurityError } from '@/lib/upload-security';

const Edit = z.object({
  revisionId: z.string().max(64).optional(),
  draft: z.unknown().optional(),
  title: z.string().trim().min(1).max(255).optional(),
  content: z.string().max(2 * 1024 * 1024).optional(),
  pid: z.string().trim().max(100).refine(pid => !pid || hydroPidPattern.test(pid), '题号格式无效').optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
  difficulty: z.number().int().min(0).max(10).optional(),
  images: AuthoringImagesSchema,
  judge: JudgeAuthoringSchema,
});
type Context = { params: Promise<{ id: string }> };

function editError(error: unknown) {
  if (error instanceof AuthError || error instanceof NativeProblemError || error instanceof UploadSecurityError) return fail(error.message, error.status);
  if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
  if (isRequestAdmissionError(error)) {
    const response = fail('题目保存服务繁忙，请保留内容稍后重试', 503);
    response.headers.set('Retry-After', '2');
    return response;
  }
  return fail(toErrorMessage(error), 500);
}

export async function GET(request: Request, context: Context) {
  try {
    await requireSuperAdmin();
    const { id } = await context.params;
    const parsed = Number(id);
    if (!/^[1-9]\d{0,9}$/.test(id) || parsed > 2_147_483_647) return fail('题目不存在', 404);
    const problem = await prisma.nativeProblem.findFirst({ where: { id: parsed, archivedAt: null } });
    if (!problem?.revisionId) return fail('题目不存在', 404);
    const revision = await prisma.nativeProblemRevision.findUniqueOrThrow({ where: { id: problem.revisionId }, select: {
      draft: true, content: true, config: true, files: { select: { scope: true, name: true, size: true }, orderBy: [{ scope: 'asc' }, { name: 'asc' }] },
    } });
    const config = problemConfig(revision.config);
    const configFile = ['config.yaml', 'config.yml', 'Config.yaml', 'Config.yml', 'config.ini'].find(name =>
      revision.files.some(file => file.name === name && file.scope === 'testdata'));
    const draft = revision.draft ?? importedObjectiveDraft(problem.title, revision.content, config) ?? null;
    let configYaml = problemConfigYaml(config);
    if (configFile) {
      const raw = await (await nativeProblemRevisionFile(problem.revisionId, 'testdata', configFile, request.signal)).text();
      configYaml = configFile === 'config.ini' ? problemConfigYaml({ ...config, ...readProblemIni(raw) }) : raw;
    }
    const files = revision.files.filter(file => file.scope === 'public' || file.scope === 'testdata' && !isProblemConfigFile(file.name))
      .map(file => ({
        ...file, downloadUrl: `/api/problems/${id}/authoring/file?${new URLSearchParams({
          scope: file.scope, name: file.name, revisionId: problem.revisionId!,
        })}`,
      }));
    return ok({ id, revisionId: problem.revisionId, title: problem.title, pid: problem.pid || '', tags: problem.tags,
      difficulty: problem.difficulty, content: revision.content, draft, configYaml, files }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return editError(error); }
}

export async function PATCH(request: Request, context: Context) {
  let release: (() => void) | undefined;
  try {
    await requireSuperAdmin(request);
    release = await acquireProblemAuthoring(request.signal);
    const { id } = await context.params;
    const { input: changes, files, archiveConfig } = await parseProblemAuthoringRequest(request, Edit);
    if (changes.draft !== undefined) {
      const issues = validateProblemDraft(changes.draft);
      if (issues.length) return fail(issues[0].message, 400, { issues });
      if (Buffer.byteLength(JSON.stringify(changes.draft)) > 6 * 1024 * 1024) return fail('题目及测试数据总量不能超过 6 MiB');
    }
    const images = await authoringImageFiles(changes.images);
    const draft = changes.draft as ProblemDraft | undefined;
    const archivedDraft = archiveConfig !== undefined && draft ? compileProblemDraft(draft) : undefined;
    const judge = archiveConfig !== undefined ? { ...changes.judge, configYaml: archiveConfig } : changes.judge;
    return ok(await updateNativeProblem(id, { ...changes, images, files, signal: request.signal, judge,
      draft: archivedDraft ? undefined : draft, title: archivedDraft?.title.trim() ?? changes.title,
      content: archivedDraft?.content ?? changes.content,
    }));
  } catch (error) { return editError(error); }
  finally { release?.(); }
}

export const OPTIONS = options;
