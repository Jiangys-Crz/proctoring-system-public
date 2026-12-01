'use client';

import { useRouter } from 'next/navigation';
import { ProblemCreateEditor } from './ProblemCreateDialog';
import { ProblemEditEditor } from './ProblemEditDialog';

export function ProblemAuthoringRoute({ problemId, examId }: { problemId?: string; examId?: string }) {
  const router = useRouter();
  const bank = '/dashboard/problems';
  if (!problemId) return <ProblemCreateEditor onClose={() => router.replace(bank)} />;

  const detail = bank + '/' + encodeURIComponent(problemId) + (examId ? '?examId=' + encodeURIComponent(examId) : '');
  const returnToProblem = () => router.replace(detail);
  return <ProblemEditEditor problemId={problemId} onClose={returnToProblem} onSaved={returnToProblem}
    onDeleted={examId ? undefined : () => router.replace(bank)} />;
}
