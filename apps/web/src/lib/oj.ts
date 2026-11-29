import type { Exam } from '@prisma/client';
import { novaJudgeContestUrl } from './novajudge';
import { hydroBrowserTarget } from './hydro-browser';

export function browserContestUrl(exam: Exam) {
  if (exam.platform === 'NOVAJUDGE') return novaJudgeContestUrl(exam);
  const { base, contestId } = hydroBrowserTarget(exam.platformBaseUrl, exam.platformContestId);
  return `${base}/contest/${contestId}`;
}
