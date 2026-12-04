import { redirect } from 'next/navigation';
import { ExamsPageClient } from '@/components/ExamsPageClient';
import { getCurrentUser } from '@/lib/auth';

export default async function ExamsPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  return <ExamsPageClient role={user.role} userId={user.id} />;
}
