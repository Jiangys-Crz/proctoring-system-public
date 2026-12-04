import { redirect, notFound } from 'next/navigation';
import { ReactionAdminClient } from '@/components/ReactionAdminClient';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { canManageExam } from '@/lib/permissions';
import { supportsReaction } from '@/lib/reaction-source';

export default async function ReactionPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ from?: string | string[] }> }) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (!await canManageExam(user, id)) redirect(`/dashboard/exams/${id}`);
  const exam = await prisma.exam.findUnique({ where: { id }, select: { platform: true } });
  if (!exam) notFound();
  if (!supportsReaction(exam.platform)) redirect(`/dashboard/exams/${id}`);
  const { from } = await searchParams;
  return <ReactionAdminClient examId={id} from={typeof from === 'string' ? from : undefined} />;
}
