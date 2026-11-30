import { createHash } from 'node:crypto';
import { NATIVE_SUBMISSION_LANGUAGES } from '@cwnupaa/proctor-shared';
import { z } from 'zod';
import { prisma } from './db';
import { problemConfig } from './native-problems';
import type { NativeJudgeNode } from './native-judge-settings';
import { boundedJudgeJson, cachedNativeJudgeHealth, nativeJudgeNodeHeaders, nativeJudgeNodeUrl, noteNativeJudgeBusy, noteNativeJudgeFailure } from './native-judge-node';

export const nativeJudgeLanguages = NATIVE_SUBMISSION_LANGUAGES.map(({ id, name }) => ({ id, name }));

const JudgeResult = z.object({
  status: z.number().int().min(1).max(33),
  statusText: z.string().max(80),
  score: z.number().finite(),
  time: z.number().int().nonnegative(),
  memory: z.number().int().nonnegative(),
  testCases: z.array(z.object({
    id: z.number().int().optional(), subtaskId: z.number().int().optional(), status: z.number().int(),
    score: z.number().finite().optional(), time: z.number().finite(), memory: z.number().finite(),
    message: z.string().max(1000).optional(),
  })).max(1000),
  subtasks: z.record(z.string(), z.object({ status: z.number().int(), score: z.number().finite(), type: z.string().optional() })),
});

async function queryJudgeRevision(revisionId: string) {
  const revision = await prisma.nativeProblemRevision.findUnique({
    where: { id: revisionId },
    select: { config: true, files: { where: { scope: 'testdata' }, select: { name: true, content: true }, orderBy: { name: 'asc' } } },
  });
  return revision && { config: problemConfig(revision.config), files: revision.files };
}

type Revision = NonNullable<Awaited<ReturnType<typeof queryJudgeRevision>>>;
const runtime = globalThis as typeof globalThis & { judgeRevisionReads?: Map<string, ReturnType<typeof queryJudgeRevision>> };
const revisionReads = runtime.judgeRevisionReads ??= new Map();
function loadJudgeRevision(revisionId: string) {
  const pending = revisionReads.get(revisionId);
  if (pending) return pending;
  const reading = queryJudgeRevision(revisionId).finally(() => revisionReads.delete(revisionId));
  revisionReads.set(revisionId, reading);
  return reading;
}

const base64ChunkBytes = 192 * 1024; // Multiples of three avoid padding between encoded chunks.
const fileEnd = Buffer.from('"}');
const submissionEnd = Buffer.from(']}');

function revisionRequest(submission: string, revision: Revision) {
  const prefix = Buffer.from(`${submission.slice(0, -1)},"config":${JSON.stringify(revision.config)},"files":[`);
  const files = revision.files.map(({ name, content }, index) => ({
    prefix: Buffer.from(`${index ? ',' : ''}{"name":${JSON.stringify(name)},"content":"`),
    content: Buffer.from(content.buffer, content.byteOffset, content.byteLength),
  }));
  const contentLength = files.reduce((sum, file) => sum + file.prefix.byteLength + fileEnd.byteLength
    + 4 * Math.ceil(file.content.byteLength / 3), prefix.byteLength + submissionEnd.byteLength);

  // Preserve the wire format and length on both old and new nodes. Encode only
  // the next chunk the transport can accept, rather than rebuilding a whole package per submission.
  function* chunks() {
    yield prefix;
    for (const file of files) {
      yield file.prefix;
      for (let offset = 0; offset < file.content.byteLength; offset += base64ChunkBytes) {
        yield Buffer.from(file.content.toString('base64', offset, offset + base64ChunkBytes));
      }
      yield fileEnd;
    }
    yield submissionEnd;
  }
  const iterator = chunks();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() { iterator.return(); },
  }, { highWaterMark: 0 });
  return { body, contentLength };
}

export class NativeJudgeBusyError extends Error {
  constructor(readonly delayMs: number) {
    super('判题节点繁忙，提交已排队等待重试');
  }
}

export async function runNativeJudge(node: NativeJudgeNode, id: string, revisionId: string, lang: string, code: string, answerFile?: Uint8Array | null) {
  const capabilities = cachedNativeJudgeHealth(node);
  if (capabilities.state === 'unavailable' && capabilities.message) throw new Error(capabilities.message);
  if (!capabilities.testlibComparatorsOnly) throw new Error('判题节点须升级到仅支持 testlib 比较器的版本');
  if (answerFile && !capabilities.answerFileUpload) throw new Error('判题节点须升级到支持答案文件的版本');
  if (!capabilities.submissionLanguages) throw new Error('判题节点须升级到支持 C++23、C23、PyPy3 和 JDK 21 的版本');
  // Include the database namespace so shared nodes cannot confuse revisions across installations.
  const revisionKey = capabilities.revisionCache
    ? createHash('sha256').update(JSON.stringify([process.env.APP_BASE_URL, process.env.DATABASE_URL, revisionId])).digest('hex')
    : undefined;
  let signal: AbortSignal | undefined;
  const submission = JSON.stringify({ id, lang, code, revisionKey,
    ...(answerFile ? { answerFileBase64: Buffer.from(answerFile.buffer, answerFile.byteOffset, answerFile.byteLength).toString('base64') } : {}) });
  const send = async (revision?: Revision) => {
    let response: Response | undefined;
    try {
      const request = revision && revisionRequest(submission, revision);
      const headers = { 'content-type': 'application/json', ...nativeJudgeNodeHeaders(node),
        'x-proctor-judge-concurrency': String(node.concurrency),
        ...(request && { 'content-length': String(request.contentLength) }) };
      const options: RequestInit & { duplex?: 'half' } = {
        method: 'POST', headers, cache: 'no-store', redirect: 'error',
        ...(request ? { body: request.body, duplex: 'half' } : { body: submission }),
        signal: signal ??= AbortSignal.timeout(10 * 60_000),
      };
      response = await fetch(nativeJudgeNodeUrl(node, 'judge'), options);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (!revision && response.status === 428) return null;
        if (response.status === 429) {
          const retryAfter = Number(response.headers.get('retry-after')) || 1;
          const delayMs = Math.max(1000, Math.min(5000, retryAfter * 1000));
          noteNativeJudgeBusy(node, delayMs);
          throw new NativeJudgeBusyError(delayMs);
        }
        throw new Error('判题节点暂不可用');
      }
      return JudgeResult.parse(await boundedJudgeJson(response, 2 * 1024 * 1024));
    } catch (error) {
      if (error instanceof NativeJudgeBusyError) throw error;
      noteNativeJudgeFailure(node, response?.ok ? undefined : response?.status);
      throw new Error('判题节点暂不可用，提交已排队等待重试');
    }
  };

  let result = revisionKey ? await send() : null;
  if (!result) {
    const revision = await loadJudgeRevision(revisionId);
    if (!revision) throw new Error('找不到该提交锁定的题目版本');
    result = await send(revision);
  }
  if (!result) throw new Error('判题节点未返回结果，提交已排队等待重试');
  return {
    ...result,
    totalTestCases: result.testCases.length,
    passedTestCases: result.testCases.filter(test => test.status === 1).length,
    judgeAt: new Date(),
  };
}
