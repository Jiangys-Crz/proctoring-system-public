import { ExamDetailRoute } from '../../ExamDetailRoute';

export default async function BrowserPolicyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <div className="exam-workspace-page exam-management-workspace"><ExamDetailRoute id={id} tab="settings" settingsTab="browser-policy" /></div>;
}
