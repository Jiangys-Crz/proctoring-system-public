import { redirect } from 'next/navigation';
import { ProblemAuthoringRoute } from '@/components/ProblemAuthoringRoute';
import { getCurrentUser } from '@/lib/auth';

export const metadata = { title: '编辑题目' };

export default async function EditProblemPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ examId?: string }>;
}) {
  const [user, { id }, query] = await Promise.all([getCurrentUser(), params, searchParams]);
  if (!user) redirect('/login');
  if (user.role !== 'SUPER_ADMIN') redirect('/dashboard/exams');
  return <ProblemAuthoringRoute key={id} problemId={id} examId={typeof query.examId === 'string' ? query.examId : undefined} />;
}
