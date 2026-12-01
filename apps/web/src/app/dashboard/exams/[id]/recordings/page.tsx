import { notFound, redirect } from 'next/navigation';
import { ExamHistoryFrame } from '@/components/ExamHistoryFrame';
import { RecordingsPageClient } from '@/components/RecordingsPageClient';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { getExamAccess } from '@/lib/permissions';

export default async function ExamRecordingsPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  const { id } = await params;
  const { accessible, manageable } = await getExamAccess(user, id);
  if (!accessible) redirect('/dashboard/exams');
  const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true } });
  if (!exam) notFound();
  return <ExamHistoryFrame examId={id} current="recordings" canManage={manageable}>
    <RecordingsPageClient key={id} examId={id} />
  </ExamHistoryFrame>;
}
