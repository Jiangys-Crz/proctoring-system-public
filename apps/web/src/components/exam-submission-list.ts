import { submissionVerdictOptions } from '@/lib/submission-verdicts';

export type Submission = {
  id: string; lang: string; status: number; statusText: string | null; score: number;
  passedTestCases: number; totalTestCases: number; createdAt: string;
  candidate: { examNumber: string; name: string | null; studentId: string | null; teamName: string | null };
  problem: { order: number; label?: string | null; title: string; sourceDeleted?: boolean };
};

export type Cursor = { before: string; beforeId: string };
export type Page = { rows: Submission[]; next: Cursor | null };

export function resultText(submission: Submission) {
  return submission.statusText || submissionVerdictOptions.find(option => option.statuses.includes(submission.status))?.label
    || `状态 ${submission.status}`;
}

export function resultTone(status: number) {
  if ([0, 20, 21, 22].includes(status)) return 'pending';
  if ([1, 32].includes(status)) return 'accepted';
  if ([9, 30, 31].includes(status)) return 'ignored';
  return 'failed';
}
