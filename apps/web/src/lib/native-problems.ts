import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { problemLimits } from './problem-limits';
import { authoredProblem, type PackagedProblem, type ProblemFile } from './native-problem-package';
import type { ProblemDraft } from './problem-authoring';

export const NATIVE_PROBLEM_DOMAIN = 'proctor-native';

export class NativeProblemError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const fileKey = (name: string) => createHash('sha256').update(name).digest('hex');
export const nativeProblemId = (id: string) => /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2_147_483_647 ? Number(id) : -1;
export const problemConfig = (config: unknown) => (config && typeof config === 'object' && !Array.isArray(config) ? config : {}) as Record<string, unknown>;
const fileMetadata = { where: { scope: 'public' }, select: { name: true, size: true }, orderBy: { name: 'asc' } } satisfies Prisma.NativeProblemFileFindManyArgs;
const revisionSelect = { id: true, problemId: true, content: true, config: true, score: true, files: fileMetadata } satisfies Prisma.NativeProblemRevisionSelect;
export function publicProblemConfig(config: unknown) {
  const value = { ...problemConfig(config) };
  for (const key of ['answers', 'key', 'checker', 'interactor', 'manager', 'validator', 'judge_extra_files', 'user_extra_files', 'cases', 'subtasks']) delete value[key];
  // Frontends read effective case-level limits. Keep that projection without exposing file names.
  const limits = problemLimits(problemConfig(config));
  if (limits.timeLimitMs) value.timeMax = limits.timeLimitMs;
  if (limits.memoryLimitMb) value.memoryMax = limits.memoryLimitMb;
  return value;
}

export async function currentNativeProblem(id: string, archived = false, tx = prisma) {
  const problem = await tx.nativeProblem.findFirst({ where: { id: nativeProblemId(id), ...(archived ? {} : { archivedAt: null }) } });
  if (!problem?.revisionId) return null;
  const revision = await tx.nativeProblemRevision.findUnique({ where: { id: problem.revisionId }, select: revisionSelect });
  if (!revision || revision.problemId !== problem.id) throw new Error('题库版本不存在');
  return { problem, revision };
}

export function nativeProblemDto(loaded: NonNullable<Awaited<ReturnType<typeof currentNativeProblem>>>) {
  const { problem, revision } = loaded;
  return {
    id: String(problem.id), docId: String(problem.id), pid: problem.pid || `P${problem.id}`,
    title: problem.title, content: revision.content, html: false, config: publicProblemConfig(revision.config),
    files: revision.files, score: revision.score, tags: Array.isArray(problem.tags) ? problem.tags.map(String) : [], difficulty: problem.difficulty,
  };
}

export async function nativeProblemSearch({ query, limit, before }: { query: string; limit: number; before?: number }) {
  const q = query.trim();
  const problems = await prisma.nativeProblem.findMany({
    where: {
      archivedAt: null, revisionId: { not: null },
      ...(before ? { id: { lt: before } } : {}),
      ...(q ? { OR: [{ pid: { contains: q } }, { title: { contains: q } }, { tags: { array_contains: q } }, { id: nativeProblemId(q) }] } : {}),
    },
    orderBy: { id: 'desc' }, take: limit,
  });
  const revisions = await prisma.nativeProblemRevision.findMany({
    where: { id: { in: problems.flatMap(problem => problem.revisionId || []) } },
    select: { ...revisionSelect, content: undefined, files: undefined },
  });
  const byId = new Map(revisions.map(revision => [revision.id, revision]));
  return problems.flatMap(problem => {
    const revision = byId.get(problem.revisionId!);
    return revision ? [nativeProblemDto({ problem, revision: { ...revision, content: '', files: [] } })] : [];
  });
}

async function writeRevision(tx: Prisma.TransactionClient, problemId: number, data: PackagedProblem, files = data.files) {
  const revision = await tx.nativeProblemRevision.create({ data: {
    problemId, content: data.content, config: data.config as Prisma.InputJsonObject,
    score: data.score, ...(data.draft ? { draft: data.draft as unknown as Prisma.InputJsonObject } : {}),
  } });
  for (const file of files) {
    await tx.nativeProblemFile.create({ data: {
      revisionId: revision.id, scope: file.scope, key: fileKey(file.name), name: file.name,
      size: file.content.length, content: Buffer.from(file.content),
    } });
  }
  await tx.nativeProblem.update({ where: { id: problemId }, data: { revisionId: revision.id } });
  return revision;
}

function createResult(problem: Pick<Awaited<ReturnType<typeof prisma.nativeProblem.create>>, 'id' | 'title' | 'pid'>) {
  return { id: String(problem.id), docId: String(problem.id), pid: problem.pid || `P${problem.id}`, title: problem.title };
}

export async function createAuthoredProblem(draft: ProblemDraft | undefined, requestKey: string, requestHash?: string, pid?: string) {
  const data = draft ? authoredProblem(draft) : undefined;
  function sameIntent(saved: { requestHash: string | null; archivedAt: Date | null }) {
    if (requestHash && saved.requestHash !== requestHash) throw new NativeProblemError('本次创建内容已固定，请使用原内容继续保存', 409);
    if (saved.archivedAt) throw new NativeProblemError('本次创建的题目已归档', 409);
  }
  try {
    return await prisma.$transaction(async tx => {
      const prior = await tx.nativeProblem.findUnique({ where: { requestKey } });
      if (prior) { sameIntent(prior); return createResult(prior); }
      if (!data) throw new NativeProblemError('未找到本次创建记录，请使用原内容重新保存', 409);
      const saved = await tx.nativeProblem.create({ data: { pid, title: data.title, tags: [], requestKey, requestHash } });
      await writeRevision(tx, saved.id, data);
      return createResult(saved);
    }, { timeout: 60_000 });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const prior = await prisma.nativeProblem.findUnique({ where: { requestKey } });
    if (!prior) throw error;
    sameIntent(prior);
    return createResult(prior);
  }
}

export async function importNativeProblems(rows: PackagedProblem[], legacyDomain?: string) {
  if (legacyDomain && (rows.some(row => !row.sourceId) || new Set(rows.map(row => row.sourceId)).size !== rows.length)) {
    throw new NativeProblemError('保留旧题号时需要 Hydro 导出包中的唯一数字文档目录');
  }
  return prisma.$transaction(async tx => {
    const imported = [];
    for (const row of rows) {
      let record = row.sourceId && legacyDomain ? await tx.nativeProblem.findUnique({ where: { id: row.sourceId } }) : null;
      if (record) {
        if (record.legacyDomain !== legacyDomain) throw new NativeProblemError(`旧题号 ${row.sourceId} 已被本地题库占用`, 409);
        // A rerun after response loss preserves any revisions already attached to exams.
        const revision = await tx.nativeProblemRevision.findFirstOrThrow({ where: { problemId: record.id }, orderBy: { createdAt: 'asc' } });
        await attachLegacyProblem(tx, legacyDomain!, String(record.id), revision.id);
      } else {
        const pid = row.pid && !await tx.nativeProblem.findUnique({ where: { pid: row.pid }, select: { id: true } }) ? row.pid : null;
        record = await tx.nativeProblem.create({ data: {
          ...(legacyDomain ? { id: row.sourceId, legacyDomain } : {}), title: row.title, tags: row.tags, difficulty: row.difficulty, pid,
        } });
        const revision = await writeRevision(tx, record.id, row);
        if (legacyDomain) await attachLegacyProblem(tx, legacyDomain, String(record.id), revision.id);
      }
      imported.push(createResult(record));
    }
    return imported;
  }, { timeout: 180_000 });
}

async function attachLegacyProblem(tx: Prisma.TransactionClient, domain: string, id: string, revision: string) {
  const unlinked = await tx.examProblem.findMany({
    where: { hydroDomain: domain, hydroProblemId: id, sourceDeleted: false, nativeRevisionId: null },
    select: { id: true },
  });
  await tx.examProblem.updateMany({
    where: { id: { in: unlinked.map(problem => problem.id) }, nativeRevisionId: null },
    data: { nativeRevisionId: revision },
  });
  await tx.problemSubmission.updateMany({
    where: { problemId: id, judgeAt: null, nativeRevisionId: null, status: { in: [0, 20, 21, 22] } },
    data: { nativeRevisionId: revision, hydroRecordId: null, judgeClaimedAt: null, judgeWriteToken: '' },
  });
  await tx.contestSubmission.updateMany({
    where: { problemId: { in: unlinked.map(problem => problem.id) }, isHistoricalCopy: false,
      judgeAt: null, status: { in: [0, 20, 21, 22] } },
    data: { hydroRecordId: null, deferredJudge: true, judgeClaimedAt: null, judgeError: null },
  });
}

export async function updateNativeProblem(id: string, changes: { draft?: ProblemDraft; title?: string; content?: string; tags?: string[]; difficulty?: number; pid?: string; revisionId?: string }) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM NativeProblem WHERE id = ${nativeProblemId(id)} FOR UPDATE`;
    const problem = await tx.nativeProblem.findFirst({ where: { id: nativeProblemId(id), archivedAt: null } });
    if (!problem?.revisionId) throw new NativeProblemError('题目不存在', 404);
    if (changes.revisionId && changes.revisionId !== problem.revisionId) throw new NativeProblemError('题目已被修改，请刷新后继续编辑', 409);
    const old = await tx.nativeProblemRevision.findUniqueOrThrow({ where: { id: problem.revisionId } });
    const title = changes.draft?.title.trim() || changes.title || problem.title;
    if (changes.draft) {
      const data = authoredProblem(changes.draft);
      const publicFiles = await tx.nativeProblemFile.findMany({ where: { revisionId: old.id, scope: 'public' } });
      const files = publicFiles.map(file => ({ scope: 'public', name: file.name, content: file.content }) satisfies ProblemFile);
      await writeRevision(tx, problem.id, data, [...files, ...data.files]);
    } else if (changes.content !== undefined || changes.title !== undefined) {
      const draft = old.draft ? { ...old.draft as unknown as ProblemDraft, title } : undefined;
      if (changes.content !== undefined && draft) throw new NativeProblemError('请通过题目表单编辑题面');
      const data = { title, tags: [], difficulty: 0, content: changes.content ?? old.content, score: old.score,
        config: problemConfig(old.config), draft, files: [] };
      const revision = await writeRevision(tx, problem.id, data);
      await tx.$executeRaw`
        INSERT INTO NativeProblemFile (revisionId, scope, \`key\`, name, content, size)
        SELECT ${revision.id}, scope, \`key\`, name, content, size FROM NativeProblemFile WHERE revisionId = ${old.id}`;
    }
    try {
      return createResult(await tx.nativeProblem.update({ where: { id: problem.id }, data: {
        title, tags: changes.tags, difficulty: changes.difficulty, pid: changes.pid === '' ? null : changes.pid,
      } }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new NativeProblemError('该题号已用于其他题目', 409);
      throw error;
    }
  }, { timeout: 60_000 });
}

export async function nativeExamProblem(id: string) {
  const loaded = await currentNativeProblem(id);
  if (!loaded) throw new NativeProblemError('题库中的题目不存在', 404);
  const { problem, revision } = loaded;
  const config = publicProblemConfig(revision.config);
  const limits = problemLimits(problemConfig(revision.config));
  return {
    nativeRevisionId: revision.id, hydroDomain: NATIVE_PROBLEM_DOMAIN, hydroProblemId: String(problem.id),
    title: problem.title, content: revision.content, html: false, problemType: String(config.type || 'default'),
    config: config as Prisma.InputJsonObject, hydroScore: revision.score, ...limits,
    languages: Array.isArray(config.langs) ? config.langs.filter((lang): lang is string => typeof lang === 'string') : [],
    files: revision.files as Prisma.InputJsonValue,
  };
}

export async function nativeProblemFile(revisionId: string, name: string) {
  const file = await prisma.nativeProblemFile.findUnique({
    where: { revisionId_scope_key: { revisionId, scope: 'public', key: fileKey(name) } },
    select: { content: true, size: true },
  });
  if (!file) throw new NativeProblemError('题目附件不存在', 404);
  const contentType: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
    '.webp': 'image/webp', '.avif': 'image/avif', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
  };
  return new Response(new Uint8Array(file.content), {
    headers: { 'content-length': String(file.size), 'content-type': contentType[extname(name).toLowerCase()] || 'application/octet-stream' },
  });
}

export async function nativeProblemAnswers(revisionId: string) {
  const revision = await prisma.nativeProblemRevision.findUniqueOrThrow({ where: { id: revisionId }, select: { config: true } });
  return problemConfig(problemConfig(revision.config).answers);
}
