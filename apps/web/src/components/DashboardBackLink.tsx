'use client';

import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import styles from './DashboardBackLink.module.css';

type BrowserNavigation = {
  currentEntry: { index: number } | null;
  entries(): { url: string | null }[];
};

export function DashboardBackLink({ href, children, className, replace = true }: {
  href: string;
  children: ReactNode;
  className?: string;
  replace?: boolean;
}) {
  return <Link href={href} replace={replace} className={[styles.back, className].filter(Boolean).join(' ')}
    onNavigate={event => {
      const navigation = (window as Window & { navigation?: BrowserNavigation }).navigation;
      const index = navigation?.currentEntry?.index ?? -1;
      if (replace && index > 0 && navigation?.entries()[index - 1]?.url === new URL(href, window.location.href).href) {
        event.preventDefault();
        window.history.back();
      }
    }}>
    <ArrowLeft size={16} aria-hidden="true" />{children}
  </Link>;
}
