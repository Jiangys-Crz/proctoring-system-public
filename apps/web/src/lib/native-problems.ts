import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { problemLimits } from './problem-limits';
import { type PackagedProblem, type ProblemFile } from './native-problem-package';
import type { ProblemDraft } from './problem-authoring';
import { problemRevision, type PriorProblemFile } from './native-problem-revision';
import type { JudgeAuthoringChanges } from './problem-authoring-request';
import { isProblemConfigFile, readProblemIni, safeProblemFileName, type NativeProblemFileScope } from './native-problem-config';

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
  const source = problemConfig(config);
  const value: Record<string, unknown> = Object.fromEntries(['type', 'time', 'memory', 'timeLimit', 'memoryLimit', 'score', 'detail']
    .filter(key => ['number', 'string'].includes(typeof source[key]))
    .map(key => [key, source[key]]));
  if (Array.isArray(source.langs)) value.langs = source.langs.filter(item => typeof item === 'string');
  if (source.type === 'submit_answer' && (source.subType === 'multi' || source.subType === 'single')) value.subType = source.subType;
  if (typeof source.filename === 'string' && safeProblemFileName(source.filename, 'public')
    && (source.type === 'default' || !source.type || source.type === 'submit_answer' && source.subType === 'multi')) {
    value.filename = source.filename;
  }
  // Frontends read effective case-level limits. Keep that projection without exposing file names.
  const limits = problemLimits(source);
  if (limits.timeLimitMs) value.timeMax = limits.timeLimitMs;
  if (limits.memoryLimitMb) value.memoryMax = limits.memoryLimitMb;
  return value;
}

export async function currentNativeProblem(id: string, archived = false, tx = prisma) {
  const problem = await tx.nativeProblem.findFirst({ where: { id: nativeProblemId(id), ...(archived ? {} : { archivedAt: null }) } });
  if (!problem?.revisionId) return null;
  const revision = await tx.nativeProblemRevision.findUnique({ where: { id: problem.revisionId }, select: revisionSelect });
  if (!revision && !await tx.nativeProblem.count({ where: {
    id: problem.id, revisionId: problem.revisionId, ...(archived ? {} : { archivedAt: null }),
  } })) return null;
  if (!revision || revision.problemId !== problem.id) throw new Error('题库版本不存在');
  return { problem, revision };
}

// Attachment and trial-submission requests need the current owned revision,
// but neither needs the statement or the directory of public files.
export async function nativeProblemReference(id: string, purpose: 'attachment' | 'submission') {
  const problemId = nativeProblemId(id);
  if (problemId < 0) return null;
  const submissionConfig = purpose === 'submission' ? Prisma.sql`, JSON_OBJECT(
    'type', JSON_EXTRACT(r.config, '$.type'), 'langs', JSON_EXTRACT(r.config, '$.langs'),
    'subType', JSON_EXTRACT(r.config, '$.subType'), 'filename', JSON_EXTRACT(r.config, '$.filename')
  ) AS config` : Prisma.empty;
  const [row] = await prisma.$queryRaw<Array<{ id: string | null; ownerId: number | null; config?: Prisma.JsonValue }>>`
    SELECT r.id, r.problemId AS ownerId ${submissionConfig}
    FROM NativeProblem p LEFT JOIN NativeProblemRevision r ON r.id = p.revisionId
    WHERE p.id = ${problemId} AND p.archivedAt IS NULL AND OCTET_LENGTH(p.revisionId) > 0
  `;
  if (!row) return null;
  if (!row.id || row.ownerId !== problemId) throw new Error('题库版本不存在');
  return { id: row.id, config: row.config };
}

/** Hold the bank version owner until related records or exam snapshots commit. */
export async function lockNativeProblems(tx: Prisma.TransactionClient, ids: readonly string[]) {
  if (!ids.length) return new Map<string, string>();
  const selected = [...new Set(ids.map(nativeProblemId))].sort((a, b) => a - b);
  const rows = await tx.$queryRaw<Array<{ id: number; revisionId: string }>>`
    SELECT id, revisionId FROM NativeProblem
    WHERE id IN (${Prisma.join(selected)}) AND archivedAt IS NULL AND revisionId IS NOT NULL
    ORDER BY id FOR SHARE`;
  if (rows.length !== selected.length) throw new NativeProblemError('题库中的题目不存在', 404);
  return new Map(rows.map(row => [String(row.id), row.revisionId]));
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

async function writeRevision(tx: Prisma.TransactionClient, problemId: number, data: PackagedProblem, files = data.files, signal?: AbortSignal) {
  const revision = await tx.nativeProblemRevision.create({ data: {
    problemId, content: data.content, config: data.config as Prisma.InputJsonObject,
    score: data.score, ...(data.draft ? { draft: data.draft as unknown as Prisma.InputJsonObject } : {}),
  } });
  let batch: Prisma.NativeProblemFileCreateManyInput[] = [];
  let bytes = 0;
  for (const file of files) {
    const { buffer, byteOffset, byteLength } = file.content;
    if (batch.length && (batch.length >= 64 || bytes + byteLength > 2 * 1024 * 1024)) {
      signal?.throwIfAborted();
      await tx.nativeProblemFile.createMany({ data: batch });
      batch = [];
      bytes = 0;
    }
    batch.push({
      revisionId: revision.id, scope: file.scope, key: fileKey(file.name), name: file.name,
      size: byteLength, content: buffer instanceof ArrayBuffer ? new Uint8Array(buffer, byteOffset, byteLength) : new Uint8Array(file.content),
    });
    bytes += byteLength;
  }
  signal?.throwIfAborted();
  if (batch.length) await tx.nativeProblemFile.createMany({ data: batch });
  await tx.nativeProblem.update({ where: { id: problemId }, data: { revisionId: revision.id } });
  return revision;
}

function createResult(problem: Pick<Awaited<ReturnType<typeof prisma.nativeProblem.create>>, 'id' | 'title' | 'pid'>) {
  return { id: String(problem.id), docId: String(problem.id), pid: problem.pid || `P${problem.id}`, title: problem.title };
}

export async function createAuthoredProblem(draft: ProblemDraft | undefined, requestKey: string, requestHash?: string, pid?: string,
  images: ProblemFile[] = [], managed?: { title?: string; content?: string; judge?: JudgeAuthoringChanges; files: ProblemFile[]; signal?: AbortSignal }) {
  const data = draft || managed?.title ? problemRevision({
    title: draft?.title.trim() ?? managed?.title ?? '', content: managed?.content, draft,
    files: [...images, ...(managed?.files ?? [])], judge: managed?.judge,
  }).data : undefined;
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
      await writeRevision(tx, saved.id, data, data.files, managed?.signal);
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

export async function importNativeProblems(rows: PackagedProblem[], legacyDomain?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (legacyDomain && (rows.some(row => !row.sourceId) || new Set(rows.map(row => row.sourceId)).size !== rows.length)) {
    throw new NativeProblemError('保留旧题号时需要 Hydro 导出包中的唯一数字文档目录');
  }
  return prisma.$transaction(async tx => {
    const imported = [];
    for (const row of rows) {
      signal?.throwIfAborted();
      if (row.sourceId && legacyDomain) {
        await tx.$queryRaw`SELECT id FROM NativeProblem WHERE id = ${row.sourceId} FOR UPDATE`;
      }
      let record = row.sourceId && legacyDomain ? await tx.nativeProblem.findUnique({ where: { id: row.sourceId } }) : null;
      if (record) {
        if (record.archivedAt && !record.revisionId) throw new NativeProblemError(`旧题号 ${row.sourceId} 仍由原考试题目使用`, 409);
        if (record.legacyDomain !== legacyDomain) throw new NativeProblemError(`旧题号 ${row.sourceId} 已被本地题库占用`, 409);
        // A rerun after response loss preserves any revisions already attached to exams.
        const revision = await tx.nativeProblemRevision.findFirstOrThrow({ where: { problemId: record.id }, orderBy: { createdAt: 'asc' } });
        await attachLegacyProblem(tx, legacyDomain!, String(record.id), revision.id);
      } else {
        const pid = row.pid && !await tx.nativeProblem.findUnique({ where: { pid: row.pid }, select: { id: true } }) ? row.pid : null;
        record = await tx.nativeProblem.create({ data: {
          ...(legacyDomain ? { id: row.sourceId, legacyDomain } : {}), title: row.title, tags: row.tags, difficulty: row.difficulty, pid,
        } });
        const revision = await writeRevision(tx, record.id, row, row.files, signal);
        if (legacyDomain) await attachLegacyProblem(tx, legacyDomain, String(record.id), revision.id);
      }
      imported.push(createResult(record));
    }
    signal?.throwIfAborted();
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

async function copyRevisionFiles(tx: Prisma.TransactionClient, previous: string, revision: string, files: PriorProblemFile[]) {
  const changed = files.filter(({ original, current }) => !current || current.name !== original.name);
  const renamed = changed.flatMap(({ original, current }) => current ? [{ original, current }] : []);
  const where = ({ original }: PriorProblemFile) => Prisma.sql`(scope = ${original.scope} AND \`key\` = ${fileKey(original.name)})`;
  const excluded = changed.length ? Prisma.sql`AND NOT (${Prisma.join(changed.map(where), ' OR ')})` : Prisma.empty;
  await tx.$executeRaw`
    INSERT INTO NativeProblemFile (revisionId, scope, \`key\`, name, content, size)
    SELECT ${revision}, scope, \`key\`, name, content, size FROM NativeProblemFile WHERE revisionId = ${previous} ${excluded}`;
  if (!renamed.length) return;
  const key = Prisma.join(renamed.map(row => Prisma.sql`WHEN ${where(row)} THEN ${fileKey(row.current.name)}`), ' ');
  const name = Prisma.join(renamed.map(row => Prisma.sql`WHEN ${where(row)} THEN ${row.current.name}`), ' ');
  await tx.$executeRaw`
    INSERT INTO NativeProblemFile (revisionId, scope, \`key\`, name, content, size)
    SELECT ${revision}, scope, CASE ${key} END, CASE ${name} END, content, size FROM NativeProblemFile WHERE revisionId = ${previous}
    AND (${Prisma.join(renamed.map(where), ' OR ')})`;
}

export async function updateNativeProblem(id: string, changes: { draft?: ProblemDraft; title?: string; content?: string; tags?: string[]; difficulty?: number;
  pid?: string; revisionId?: string; images?: ProblemFile[]; files?: ProblemFile[]; judge?: JudgeAuthoringChanges; signal?: AbortSignal }) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM NativeProblem WHERE id = ${nativeProblemId(id)} FOR UPDATE`;
    const problem = await tx.nativeProblem.findFirst({ where: { id: nativeProblemId(id), archivedAt: null } });
    if (!problem?.revisionId) throw new NativeProblemError('题目不存在', 404);
    if (changes.revisionId && changes.revisionId !== problem.revisionId) throw new NativeProblemError('题目已被修改，请刷新后继续编辑', 409);
    const title = changes.draft?.title.trim() || changes.title || problem.title;
    const files = [...(changes.images ?? []), ...(changes.files ?? [])];
    const judge = changes.judge;
    if (changes.draft || changes.content !== undefined || changes.title !== undefined || files.length || judge?.configYaml !== undefined
      || judge?.removeFiles?.length || judge?.renameFiles?.length || judge?.manualCases?.length) {
      const old = await tx.nativeProblemRevision.findUniqueOrThrow({
        where: { id: problem.revisionId },
        include: { files: { select: { scope: true, name: true, size: true } } },
      });
      let priorConfig = problemConfig(old.config);
      const configNames = old.files.filter(file => file.scope === 'testdata' && isProblemConfigFile(file.name));
      if (configNames.length === 1 && configNames[0].name === 'config.ini') {
        const previousIni = await tx.nativeProblemFile.findUnique({
          where: { revisionId_scope_key: { revisionId: old.id, scope: 'testdata', key: fileKey('config.ini') } },
          select: { content: true },
        });
        if (previousIni) priorConfig = { ...priorConfig, ...readProblemIni(Buffer.from(previousIni.content).toString('utf8')) };
      }
      const { data, copies } = problemRevision({ title, draft: changes.draft, content: changes.content, files, judge }, {
        ...old, config: priorConfig, draft: (old.draft as ProblemDraft | null) ?? undefined,
        files: old.files.filter((file): file is typeof file & { scope: ProblemFile['scope'] } => file.scope === 'public' || file.scope === 'testdata'),
      });
      const revision = await writeRevision(tx, problem.id, data, data.files, changes.signal);
      await copyRevisionFiles(tx, old.id, revision.id, copies);
      changes.signal?.throwIfAborted();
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

type PublicFile = { content: Uint8Array; size: number };
const attachmentReadBytes = 1024 * 1024;
const attachmentWriteBytes = 64 * 1024;
const sharedFiles = globalThis as typeof globalThis & { nativeProblemFileReads?: Map<string, Promise<PublicFile | null>> };
const publicFileReads = sharedFiles.nativeProblemFileReads ??= new Map();

function readNativeFile(revisionId: string, scope: NativeProblemFileScope, key: string, offset: number) {
  const id = `${revisionId}:${scope}:${key}:${offset}`;
  const waiting = publicFileReads.get(id);
  if (waiting) return waiting;
  // Pull a bounded slice from MySQL. Narrowing only the HTTP stream still
  // allowed each attachment request to hold its entire historical BLOB.
  const read = prisma.$queryRaw<PublicFile[]>`SELECT size,
    SUBSTRING(content, ${offset + 1}, ${attachmentReadBytes}) AS content
    FROM NativeProblemFile WHERE revisionId = ${revisionId} AND scope = ${scope} AND \`key\` = ${key}`
    .then(rows => rows[0] ?? null).finally(() => publicFileReads.delete(id));
  publicFileReads.set(id, read);
  return read;
}

export async function nativeProblemRevisionFile(revisionId: string, scope: NativeProblemFileScope, name: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const key = fileKey(name);
  const file = await readNativeFile(revisionId, scope, key, 0);
  signal?.throwIfAborted();
  if (!file) throw new NativeProblemError('题目附件不存在', 404);
  const { size } = file;
  if (!Number.isSafeInteger(size) || size < 0 || file.content.byteLength !== Math.min(size, attachmentReadBytes)) {
    throw new NativeProblemError('题目附件格式不完整', 500);
  }
  const contentType: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
    '.webp': 'image/webp', '.avif': 'image/avif', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
  };
  let offset = 0, chunkOffset = 0, cancelled = false;
  let bytes: Uint8Array | null = file.content;
  const body = new ReadableStream<Uint8Array>({ async pull(controller) {
    signal?.throwIfAborted();
    if (offset === size) { bytes = null; controller.close(); return; }
    if (!bytes || chunkOffset === bytes.byteLength) {
      const chunk = await readNativeFile(revisionId, scope, key, offset);
      if (cancelled) return;
      signal?.throwIfAborted();
      if (!chunk || chunk.size !== size || chunk.content.byteLength !== Math.min(size - offset, attachmentReadBytes)) {
        throw new Error('题目附件读取中断');
      }
      bytes = chunk.content;
      chunkOffset = 0;
    }
    if (!bytes) return; // A pending chunk read was canceled.
    const end = Math.min(bytes.byteLength, chunkOffset + attachmentWriteBytes);
    controller.enqueue(bytes.subarray(chunkOffset, end));
    offset += end - chunkOffset;
    chunkOffset = end;
  }, cancel() {
    cancelled = true;
    bytes = null;
  } }, { highWaterMark: 0 });
  return new Response(body, {
    headers: { 'content-length': String(size), 'content-type': contentType[extname(name).toLowerCase()] || 'application/octet-stream' },
  });
}

export function nativeProblemFile(revisionId: string, name: string, signal?: AbortSignal) {
  return nativeProblemRevisionFile(revisionId, 'public', name, signal);
}

export async function nativeProblemAnswers(revisionId: string) {
  const revision = await prisma.nativeProblemRevision.findUniqueOrThrow({ where: { id: revisionId }, select: { config: true } });
  return problemConfig(problemConfig(revision.config).answers);
}
