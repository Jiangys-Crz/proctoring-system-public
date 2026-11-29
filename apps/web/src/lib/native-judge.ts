import { z } from 'zod';
import { prisma } from './db';
import languages from './native-judge-languages.json';
import { problemConfig } from './native-problems';

export const nativeJudgeLanguages = Object.entries(languages).map(([id, language]) => ({ id, name: language.name }));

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

export async function runNativeJudge(id: string, revisionId: string, lang: string, code: string) {
  const revision = await prisma.nativeProblemRevision.findUnique({
    where: { id: revisionId },
    select: { config: true, files: { where: { scope: 'testdata' }, select: { name: true, content: true }, orderBy: { name: 'asc' } } },
  });
  if (!revision) throw new Error('找不到该提交锁定的题目版本');
  const base = process.env.NATIVE_JUDGE_INTERNAL_URL || 'http://native-judge:4037';
  const response = await fetch(new URL('/judge', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
    body: JSON.stringify({ id, lang, code, config: problemConfig(revision.config),
      files: revision.files.map(({ name, content }) => ({ name, content: Buffer.from(content).toString('base64') })) }),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('本地判题机暂不可用'); }
  const result = JudgeResult.parse(await response.json());
  return {
    ...result,
    totalTestCases: result.testCases.length,
    passedTestCases: result.testCases.filter(test => test.status === 1).length,
    judgeAt: new Date(),
  };
}
