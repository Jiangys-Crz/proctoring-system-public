import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { ProblemsPageClient } from '@/components/ProblemsPageClient';

export default async function ProblemsPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (user.role !== 'SUPER_ADMIN') redirect('/dashboard/exams');
  return <ProblemsPageClient userId={user.id} />;
}
