'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { ExamSectionMenu } from './ExamSectionMenu';
import { examMonitorGroups } from './exam-monitor-menu';
import styles from './ExamWorkspaceNavigation.module.css';
import navStyles from './ProctorNavigation.module.css';

export function ExamHistoryFrame({ examId, current, canManage, children }: {
  examId: string;
  current: 'proctor-records' | 'recordings';
  canManage: boolean;
  children: ReactNode;
}) {
  const base = '/dashboard/exams/' + encodeURIComponent(examId);
  return <div className="exam-monitoring-layout">
    <div className="exam-monitoring-content">{children}</div>
    <aside className={`${navStyles.sidebar} ${styles.monitorNav}`}>
      <Link href={base + '/status'} className={styles.back}><ArrowLeft size={15} aria-hidden="true" />返回考生状态</Link>
      <ExamSectionMenu label="监考详情导航" groups={examMonitorGroups({ base, canManage, current })} />
    </aside>
  </div>;
}
