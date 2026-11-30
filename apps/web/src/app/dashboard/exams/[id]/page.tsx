import { redirect } from 'next/navigation';
import { ExamOverviewClient } from '@/components/ExamOverviewClient';
import { getCurrentUser } from '@/lib/auth';
import { getExamAccess } from '@/lib/permissions';

export default async function ExamDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  const { accessible, manageable } = await getExamAccess(user, id);
  if (!accessible) redirect('/dashboard/exams');
  if (!manageable) redirect(`/dashboard/exams/${encodeURIComponent(id)}/status`);
  return <ExamOverviewClient examId={id} initialCanManage canViewProctorRecords />;
}
