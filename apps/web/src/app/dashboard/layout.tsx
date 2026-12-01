import { redirect } from 'next/navigation';
import Link from 'next/link';
import { getCurrentUser } from '@/lib/auth';
import { LogoutButton } from '@/components/LogoutButton';
import { HydroNav } from '@/components/HydroNav';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user) redirect('/login');

  return (
    <div className="hydro-shell hydro-top-shell dashboard-theme">
      <header className="hydro-header">
        <div className="hydro-header-inner">
          <Link className="hydro-logo" href="/dashboard/exams">
          <img src="/brand/logo.png" alt="西华师范大学 Logo" />
          <span><strong>程序设计算法协会</strong><small>线上考试与监考平台</small></span>
          </Link>
          <HydroNav superAdmin={user.role === 'SUPER_ADMIN'} />
          <div className="hydro-user">
            <span className="hydro-avatar">{(user.nickname || user.username || user.numberId || 'A').slice(0, 1).toUpperCase()}</span>
            <span className="hydro-user-copy"><strong>{user.nickname || user.username || user.numberId}</strong><small>{user.role === 'SUPER_ADMIN' ? '超级管理员' : '管理员'}</small></span>
            <LogoutButton />
          </div>
        </div>
      </header>
      <main className="hydro-main">{children}</main>
    </div>
  );
}
