import { getCurrentUser } from '@/lib/auth';
import { ProblemDetailPageClient } from '@/components/ProblemDetailPageClient';
import { canAccessHydroProblem } from '@/lib/permissions';
import { redirect } from 'next/navigation';
export default async function ProblemDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ examId?: string }> }) { const [{ id }, query, user] = await Promise.all([params, searchParams, getCurrentUser()]); if (!user) redirect('/login'); if (!await canAccessHydroProblem(user, id)) redirect('/dashboard/exams'); return <ProblemDetailPageClient problemId={id} canManage={user.role === 'SUPER_ADMIN'} examId={query.examId} />; }
