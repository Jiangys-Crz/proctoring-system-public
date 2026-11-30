import { ExamDetailClient } from '@/components/ExamDetailClient';
import { getCurrentUser } from '@/lib/auth';
import { getExamAccess } from '@/lib/permissions';
import { redirect } from 'next/navigation';

type DetailRoute = 'status' | 'login' | 'login-restrictions' | 'qa' | 'print' | 'monitor' | 'screen' | 'settings';
type SettingsRoute = 'base' | 'problems' | 'candidates' | 'rooms' | 'external-board' | 'browser-policy';

export async function ExamDetailRoute({
  id,
  tab,
  settingsTab = 'base'
}: {
  id: string;
  tab: DetailRoute;
  settingsTab?: SettingsRoute;
}) {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  const { accessible, manageable } = await getExamAccess(user, id);
  if (!accessible) redirect('/dashboard/exams');
  if ((tab === 'settings' || tab === 'screen') && !manageable) redirect(`/dashboard/exams/${encodeURIComponent(id)}/status`);
  return <ExamDetailClient examId={id} canManage={manageable} initialTab={tab} initialSettingsTab={settingsTab} />;
}
