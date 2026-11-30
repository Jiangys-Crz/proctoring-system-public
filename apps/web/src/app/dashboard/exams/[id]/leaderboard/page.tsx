import { redirect } from 'next/navigation';
import { ExamOverviewClient } from '@/components/ExamOverviewClient';
import { getCurrentUser } from '@/lib/auth';
import { canManageExam } from '@/lib/permissions';

export default async function ExamLeaderboardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!await canManageExam(user, id)) redirect(`/dashboard/exams/${encodeURIComponent(id)}`);
  return <ExamOverviewClient examId={id} initialCanManage initialView="leaderboard" fullScreen />;
}
