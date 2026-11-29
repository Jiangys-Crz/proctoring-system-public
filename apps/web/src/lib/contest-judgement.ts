import type { ContestSubmission, Prisma } from '@prisma/client';
import { digest } from './json-digest';

// Compare the judgement separately from manual grading and judge job state.
export const judgementSelect = {
  lang: true, status: true, statusText: true, score: true,
  totalTestCases: true, passedTestCases: true, time: true, memory: true,
  testCases: true, subtasks: true, judgeAt: true,
} satisfies Prisma.ContestSubmissionSelect;

type Judgement = Omit<Pick<ContestSubmission, keyof typeof judgementSelect>, 'judgeAt' | 'testCases' | 'subtasks'> & {
  judgeAt: Date | string | null; testCases: unknown; subtasks: unknown;
};

export function sameJudgement(a: Judgement, b: Judgement): boolean {
  return a.lang === b.lang && a.status === b.status && a.statusText === b.statusText && a.score === b.score
    && a.totalTestCases === b.totalTestCases && a.passedTestCases === b.passedTestCases
    && a.time === b.time && a.memory === b.memory
    && (a.judgeAt === null ? b.judgeAt === null : b.judgeAt !== null && +new Date(a.judgeAt) === +new Date(b.judgeAt))
    && digest([a.testCases, a.subtasks]) === digest([b.testCases, b.subtasks]);
}
