'use client';

import type { ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { DashboardBackLink } from './DashboardBackLink';
import { examWorkspaceParent, recordingParent } from './exam-workspace-parent';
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
  const query = useSearchParams();
  const from = query?.get('from') ?? null;
  const withinRecordings = current === 'recordings' ? recordingParent(examId, query?.get('roomId') ?? null, query?.get('candidateId') ?? null, from) : null;
  const parent = withinRecordings ?? examWorkspaceParent(examId, 'history', canManage, from);
  return <div className="exam-monitoring-layout">
    <div className="exam-monitoring-content"><DashboardBackLink href={parent.href}>{parent.label}</DashboardBackLink>{children}</div>
    <aside className={`${navStyles.sidebar} ${styles.monitorNav}`}>
      <ExamSectionMenu label="监考详情导航" groups={examMonitorGroups({ base, canManage, current })} />
    </aside>
  </div>;
}
