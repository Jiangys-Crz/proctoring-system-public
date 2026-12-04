import { redirect } from 'next/navigation';
import { LoginPageClient } from '@/components/LoginPageClient';
import { getCurrentUser } from '@/lib/auth';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ from?: string | string[] }> }) {
  if (await getCurrentUser()) redirect('/dashboard/exams');
  const { from } = await searchParams;
  const back = from === 'guide' ? { href: '/guide', label: '返回安装指南' }
    : from === 'test' ? { href: '/test', label: '返回系统测试' }
    : { href: '/', label: '返回下载首页' };
  return <LoginPageClient back={back} />;
}
