import { redirect } from 'next/navigation';
import { ProblemAuthoringRoute } from '@/components/ProblemAuthoringRoute';
import { getCurrentUser } from '@/lib/auth';

export const metadata = { title: '创建题目' };

export default async function NewProblemPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (user.role !== 'SUPER_ADMIN') redirect('/dashboard/exams');
  return <ProblemAuthoringRoute />;
}
