'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { ArrowRight, CalendarDays, RefreshCw, Search, Users } from 'lucide-react';
import { liveManagementHref } from './contest-live-navigation';
import styles from './ContestLiveAdmin.module.css';

type Exam = {
  id: string;
  name: string;
  examCode: string;
  platform: 'HYDRO' | 'HYDRO_BROWSER' | 'NOVAJUDGE';
  startAt: string;
  _count: { candidates: number };
};

const platformLabel = { HYDRO: '本机 XCPC', HYDRO_BROWSER: 'HydroOJ 浏览器', NOVAJUDGE: 'NovaJudge' };

export function ContestLiveExamList({ exams, mode }: { exams: Exam[]; mode: 'contests' | 'displays' }) {
  const urlQuery = useSearchParams()?.get('q') || '';
  const [query, setQuery] = useState(urlQuery);
  const [refreshing, startTransition] = useTransition();
  const router = useRouter();

  useEffect(() => {
    // Next can publish an older URL while the user is still typing.
    const current = new URLSearchParams(window.location.search).get('q') || '';
    if (current === urlQuery) setQuery(current);
  }, [urlQuery]);

  function updateQuery(value: string) {
    setQuery(value);
    window.history.replaceState(null, '', liveManagementHref(mode, { query: value }));
  }

  const keyword = query.trim().toLowerCase();
  const visibleExams = exams.filter(exam => [exam.name, exam.examCode, platformLabel[exam.platform]].some(value => value.toLowerCase().includes(keyword)));

  const title = mode === 'displays' ? 'XCPC 大屏' : 'XCPC 直播';
  return <section className="grid management-page exam-publish-page" aria-labelledby="xcpc-list-title">
    <div className="card management-toolbar">
      <h1 id="xcpc-list-title" className={styles.listTitle}>{title}</h1>
      <div className="management-search">
        <Search size={17} aria-hidden="true" />
        <input type="search" aria-label="搜索考试" placeholder="搜索名称、编号或平台" value={query} onChange={event => updateQuery(event.target.value)} />
      </div>
      <div className="management-actions">
        <button className="button secondary" type="button" disabled={refreshing} onClick={() => startTransition(() => router.refresh())}><RefreshCw size={16} className={refreshing ? 'spin' : undefined} aria-hidden="true" />刷新</button>
      </div>
    </div>
    {visibleExams.length === 0 && <div className="card">{keyword ? '没有匹配的考试。' : '暂无可管理的考试。'}</div>}
    <div className="exam-publish-list">
      {visibleExams.map(exam => <article className="exam-publish-item" key={exam.id}>
        <Link className="exam-publish-main-link" href={liveManagementHref(mode, { examId: exam.id, query })}>
          <div className="exam-publish-content">
            <div className="exam-list-title"><h2>{exam.name}</h2></div>
            <div className="exam-publish-meta">
              <span>#{exam.examCode}</span>
              <span>{platformLabel[exam.platform]}</span>
              <span><CalendarDays size={16} aria-hidden="true" /><time dateTime={exam.startAt}>{new Date(exam.startAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</time></span>
              <span><Users size={16} aria-hidden="true" />{exam._count.candidates} 位考生</span>
            </div>
          </div>
          <span className="exam-publish-open">进入管理 <ArrowRight size={17} aria-hidden="true" /></span>
        </Link>
      </article>)}
    </div>
  </section>;
}
