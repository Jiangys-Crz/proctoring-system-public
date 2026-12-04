import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { canManageExam } from '@/lib/permissions';
import { ExamEditor } from '@/components/ExamEditor';
export default async function ExamSettingsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ from?: string | string[] }> }) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!await canManageExam(user, id)) redirect('/dashboard/exams');
  const { from } = await searchParams;
  return <ExamEditor examId={id} from={typeof from === 'string' ? from : undefined} />;
}
