'use client';

import type { ReactNode } from 'react';
import { useSearchParams, useSelectedLayoutSegments } from 'next/navigation';
import { DashboardBackLink } from './DashboardBackLink';

export function ProblemBankNavigation({ children }: { children: ReactNode }) {
  const [id, section, record] = useSelectedLayoutSegments() ?? [];
  const examId = useSearchParams()?.get('examId');
  let back;
  if (id && id !== 'new' && id !== 'import' && section !== 'edit') {
    const problem = '/dashboard/problems/' + encodeURIComponent(id);
    const context = examId ? '?examId=' + encodeURIComponent(examId) : '';
    if (section === 'records' && record) {
      back = <DashboardBackLink href={problem + '/records' + context}>返回提交记录</DashboardBackLink>;
    } else if (section === 'records' || section === 'submit') {
      back = <DashboardBackLink href={problem + context}>返回题目详情</DashboardBackLink>;
    } else if (!section) {
      back = examId
        ? <DashboardBackLink href={'/dashboard/exams/' + encodeURIComponent(examId) + '/problems'}>返回考试题目列表</DashboardBackLink>
        : <DashboardBackLink href="/dashboard/problems">返回题库</DashboardBackLink>;
    }
  }
  return <>
    {back && <div className="problem-bank-back">{back}</div>}
    {children}
  </>;
}
