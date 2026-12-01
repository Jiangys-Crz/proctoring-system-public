import { getCurrentUser } from '@/lib/auth';
import { ProblemDetailPageClient } from '@/components/ProblemDetailPageClient';
import { canAccessHydroProblem } from '@/lib/permissions';
import { redirect } from 'next/navigation';

export default async function ProblemDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ examId?: string }> }) {
  const [{ id }, query, user] = await Promise.all([params, searchParams, getCurrentUser()]);
  if (!user) redirect('/login');
  const bankAccess = user.role === 'SUPER_ADMIN';
  const examId = typeof query.examId === 'string' ? query.examId : undefined;
  if (!await canAccessHydroProblem(user, id, examId)) redirect('/dashboard/exams');
  return <ProblemDetailPageClient key={id} problemId={id} canManage={bankAccess} examId={examId} />;
}
