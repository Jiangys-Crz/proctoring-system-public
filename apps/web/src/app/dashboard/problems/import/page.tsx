import { redirect } from 'next/navigation';
import { ProblemImportPage } from '@/components/ProblemImportPage';
import { getCurrentUser } from '@/lib/auth';
import { MAX_HYDRO_ZIP_BYTES } from '@/lib/native-problem-package';

export const metadata = { title: '导入 HydroOJ 题包' };

export default async function ImportProblemPage() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (user.role !== 'SUPER_ADMIN') redirect('/dashboard/exams');
  return <ProblemImportPage maxBytes={MAX_HYDRO_ZIP_BYTES} />;
}
