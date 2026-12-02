'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Monitor, Radio, TvMinimal, type LucideIcon } from 'lucide-react';
import styles from './HydroNav.module.css';

type Destination = { href: string; label: string; icon: LucideIcon };
type NavItem = { href: string; label: string; children?: Destination[] };

const exams: NavItem = { href: '/dashboard/exams', label: '考试管理' };
const xcpc: NavItem = {
  href: '/dashboard/live', label: 'XCPC 工具', children: [
    { href: '/dashboard/live', label: '推流管理', icon: Radio },
    { href: '/dashboard/live/contests', label: 'XCPC 直播', icon: TvMinimal },
    { href: '/dashboard/live/displays', label: 'XCPC 大屏', icon: Monitor },
  ],
};

type OpenMenu = { href: string; pinned: boolean };
function DashboardLinks({ pathname, superAdmin }: { pathname: string; superAdmin: boolean }) {
  const items: NavItem[] = superAdmin
    ? [exams, xcpc,
      { href: '/dashboard/problems', label: '题库管理' },
      { href: '/dashboard/users', label: '用户管理' },
      { href: '/dashboard/system', label: '系统设置' },
    ]
    : [exams, xcpc];
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const expanded = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const isOpen = menu !== null;

  useEffect(() => {
    if (!isOpen) return;
    function outside(event: PointerEvent) {
      if (!expanded.current?.contains(event.target as Node)) setMenu(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (expanded.current?.contains(document.activeElement)) trigger.current?.focus();
      setMenu(null);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [isOpen]);

  return <nav className={'hydro-nav ' + styles.bar} aria-label="主导航">
    {items.map(({ href, label, children }) => {
      const active = pathname === href || pathname.startsWith(href + '/');
      if (!children) return <div key={href} className={styles.single}>
        <Link href={href} aria-current={pathname === href ? 'page' : active ? 'location' : undefined}
          className={active ? 'hydro-nav-active' : undefined}>{label}</Link>
      </div>;
      const open = menu?.href === href;
      const id = 'nav-' + href.split('/').at(-1);
      return <div key={href} ref={open ? expanded : undefined} className={styles.group} data-open={open || undefined}
        onPointerEnter={event => {
          if (event.pointerType === 'mouse') setMenu(previous => previous?.href === href ? previous : { href, pinned: false });
        }}
        onPointerLeave={event => {
          if (event.currentTarget.querySelector('[data-links]')?.contains(document.activeElement)) return;
          setMenu(previous => previous?.href === href && !previous.pinned ? null : previous);
        }}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenu(previous => previous?.href === href ? null : previous);
        }}>
        <button ref={open ? trigger : undefined} type="button" className={styles.trigger}
          data-active={active || undefined}
          aria-expanded={open} aria-controls={id}
          onClick={() => setMenu(previous => previous?.href === href && previous.pinned ? null : { href, pinned: true })}>
          {label}<ChevronDown size={14} aria-hidden="true" />
        </button>
        <div id={id} data-links className={styles.menu} hidden={!open}>
          {children.map(({ href: to, label: title, icon: Icon }) => {
            const current = pathname === to ? 'page' : to !== href && pathname.startsWith(to + '/') ? 'location' : undefined;
            return <Link href={to} key={to} aria-current={current} onClick={() => setMenu(null)}>
              <Icon size={16} aria-hidden="true" />{title}
            </Link>;
          })}
        </div>
      </div>;
    })}
  </nav>;
}

export function HydroNav({ superAdmin }: { superAdmin: boolean }) {
  const pathname = usePathname() || '';
  return <DashboardLinks key={pathname} pathname={pathname} superAdmin={superAdmin} />;
}
