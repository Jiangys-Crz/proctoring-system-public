import { Prisma, type ExamProblem } from '@prisma/client';
import { prisma } from './db';
import { digest } from './json-digest';
import { createAuthoredProblem, lockNativeProblems, nativeExamProblem, nativeProblemId, NativeProblemError } from './native-problems';
import { pruneDeletedProblemRevisions } from './native-problem-deletion';
import type { ProblemDraft } from './problem-authoring';
import { isPublicTestExam } from './public-test';
import { publicTestProblemId } from './public-test-config';

const starter: ProblemDraft = {
  kind: 'programming',
  title: 'A + B',
  content: '## 题目描述\n读入两个整数 A 和 B，输出它们的和。\n\n## 输入格式\n一行，包含两个以空格分隔的整数。\n\n## 输出格式\n一行，输出 A + B。\n\n## 样例输入\n```input1\n2 3\n```\n\n## 样例输出\n```output1\n5\n```',
  timeMs: 2000,
  memoryMb: 128,
  tests: [
    { id: 'positive', input: '2 3\n', output: '5\n', emptyInput: false, emptyOutput: false, score: 50 },
    { id: 'negative', input: '17 -29\n', output: '-12\n', emptyInput: false, emptyOutput: false, score: 50 },
  ],
};

let cache: { key: string; expiresAt: number; pending: Promise<ExamProblem> } | undefined;

async function publicTestSource(configuredId: string) {
  const id = nativeProblemId(configuredId);
  const source = await prisma.nativeProblem.findUnique({
    where: id > 0 ? { id } : { pid: configuredId },
    select: { id: true },
  });
  if (source) return String(source.id);
  if (configuredId === 'A1') {
    try {
      return (await createAuthoredProblem(starter, 'public-test-a1-v1', digest(starter), 'A1')).id;
    } catch (error) {
      // An administrator may import A1 while the first public session opens.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const installed = await prisma.nativeProblem.findUnique({ where: { pid: configuredId }, select: { id: true } });
      if (installed) return String(installed.id);
      throw error;
    }
  }
  return null;
}

/** The public test uses one local problem revision for its statement and judge data. */
export async function syncPublicTestProblem(examId: string): Promise<ExamProblem> {
  if (!await isPublicTestExam(examId)) throw new Error('不是系统测试考试');
  const configuredId = publicTestProblemId();
  const key = JSON.stringify([examId, configuredId]);
  if (cache?.key === key && cache.expiresAt > Date.now()) return cache.pending;
  const pending = (async () => {
    const source = await publicTestSource(configuredId);
    const missing = () => new Error(`系统测试题目 ${configuredId} 不存在，请联系管理员检查本机题库`);
    if (!source) throw missing();
    const problem = await nativeExamProblem(source).catch(error => {
      if (error instanceof NativeProblemError && error.status === 404) throw missing();
      throw error;
    });
    if (!['default', 'traditional'].includes(problem.problemType)) throw new Error('系统测试需要配置编程题，请联系管理员修改测试题号');
    const data = { ...problem, scorePercent: 100, score: 100 };
    return prisma.$transaction(async tx => {
      await lockNativeProblems(tx, [source]);
      const where = { examId_order: { examId, order: 0 } };
      const previous = await tx.examProblem.findUnique({ where, select: { nativeRevisionId: true } });
      const saved = await tx.examProblem.upsert({ where, create: { examId, order: 0, ...data }, update: data });
      if (previous?.nativeRevisionId && previous.nativeRevisionId !== data.nativeRevisionId) {
        await pruneDeletedProblemRevisions(tx, [previous.nativeRevisionId]);
      }
      return saved;
    }, { isolationLevel: 'ReadCommitted' });
  })();
  const next = { key, expiresAt: Infinity, pending };
  next.pending = pending.then(saved => {
    next.expiresAt = Date.now() + 10_000;
    return saved;
  }).catch(error => {
    if (cache === next) cache = undefined;
    throw error;
  });
  cache = next;
  return next.pending;
}

export async function publicTestJudgeProblem(examId: string) {
  return Number((await syncPublicTestProblem(examId)).hydroProblemId);
}
