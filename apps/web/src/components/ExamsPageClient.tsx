'use client';

import { NATIVE_CONTEST_RULES, type ExamPlatform } from '@cwnupaa/proctor-shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ArrowRight, CalendarDays, ChevronDown, Clock3, LoaderCircle, PencilLine, Plus, RefreshCw, Search, Users, Video } from 'lucide-react';
import { api } from './api';
import { useDashboardListState } from './useDashboardListState';
import styles from './ExamsPageClient.module.css';
import { compareExamStart } from '@/lib/exam-list-order';

interface ExamSummary {
  platform: ExamPlatform; id: string; examCode: string; name: string; startAt: string; endAt: string; durationMinutes: number;
  contestRule: 'GPLT' | 'XCPC' | 'LANQIAO' | 'ACM' | 'OI' | 'IOI' | 'KS'; canManage: boolean;
  _count?: { candidates: number };
}
const listDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const ruleLabels = { GPLT: 'GPLT', XCPC: 'XCPC', LANQIAO: 'LANQIAO', ACM: 'XCPC', OI: 'OI', IOI: 'IOI', KS: 'KS' };
const platformLabels = { HYDRO: '本平台答题', NOVAJUDGE: 'NovaJudge', HYDRO_BROWSER: 'HydroOJ 浏览器' };
const statusLabels = { upcoming: '未开始', ongoing: '进行中', ended: '已结束' };
type ExamStatus = keyof typeof statusLabels;
const defaultFilters = { query: '', rule: '', platform: '', status: '' };

function examStatus(exam: ExamSummary, now: number): ExamStatus {
  if (+new Date(exam.endAt) <= now) return 'ended';
  return +new Date(exam.startAt) <= now ? 'ongoing' : 'upcoming';
}

function durationLabel(minutes: number) {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [hours ? `${hours} 小时` : '', rest ? `${rest} 分钟` : ''].filter(Boolean).join(' ') || '0 分钟';
}
export function ExamsPageClient({ role, userId }: { role: 'ADMIN' | 'SUPER_ADMIN'; userId: string }) {
  const [exams, setExams] = useState<ExamSummary[]>([]);
  const [{ query, rule, platform, status }, setFilters] = useDashboardListState('dashboard:exams:' + userId, defaultFilters);
  function setFilter(name: keyof typeof defaultFilters, value: string) {
    setFilters(current => ({ ...current, [name]: value }));
  }
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  async function load() {
    setLoading(true); setError('');
    try { setExams(await api<ExamSummary[]>('/api/exams?view=list')); setNow(Date.now()); }
    catch (err) { setError(err instanceof Error ? err.message : '加载失败'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const keyword = query.trim().toLocaleLowerCase();
  const visibleExams = exams.filter(exam => (!rule || ruleLabels[exam.contestRule] === rule)
    && (!platform || exam.platform === platform)
    && (!status || examStatus(exam, now) === status)
    && (exam.name.toLocaleLowerCase().includes(keyword) || exam.examCode.toLocaleLowerCase().includes(keyword))
  ).sort((a, b) => compareExamStart(a, b, now));

  const filtered = Boolean(keyword || rule || platform || status);

  return <div className={'management-page ' + styles.page}>
    <div className={'card management-toolbar ' + styles.toolbar}>
      <div className="exam-list-filters">
        <select aria-label="考试赛制" value={rule} onChange={event => setFilter('rule', event.target.value)}>
          <option value="">全部赛制</option>
          {NATIVE_CONTEST_RULES.map(value => <option key={value}>{value}</option>)}
        </select>
        <select aria-label="考试平台" value={platform} onChange={event => setFilter('platform', event.target.value)}>
          <option value="">全部平台</option>
          {Object.entries(platformLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <div className="exam-status-filters" role="group" aria-label="考试状态">
        <button type="button" aria-pressed={status === ''} onClick={() => setFilter('status', '')}>全部</button>
        {(Object.keys(statusLabels) as ExamStatus[]).map(value => (
          <button type="button" key={value} aria-pressed={status === value} onClick={() => setFilter('status', value)}>{statusLabels[value]}</button>
        ))}
      </div>
      <div className="management-search">
        <Search size={17} aria-hidden="true" />
        <input type="search" value={query} onChange={event => setFilter('query', event.target.value)} placeholder="搜索名称或考试编号" aria-label="搜索考试名称或编号" />
      </div>
      <div className="management-actions">
        <button className="button secondary" disabled={loading} onClick={() => void load()}><RefreshCw size={16} className={loading ? 'spin' : ''} />{loading ? '刷新中' : '刷新'}</button>
        {role === 'SUPER_ADMIN' ? <Link className="button" href="/dashboard/exams/new"><Plus size={17} />发布考试</Link> : null}
      </div>
    </div>
    {error ? <div className="exam-editor-error" role="alert">{error}</div> : null}
    <div className={styles.list} aria-label="考试列表" role="region" aria-busy={loading}>
      <div className={styles.resultHeader}>
        <span>{filtered ? '筛选结果' : '全部考试'}<strong>{loading && !exams.length ? '…' : visibleExams.length}</strong></span>
        {filtered && <button type="button" onClick={() => setFilters(defaultFilters)}>清除筛选</button>}
      </div>
      {visibleExams.map(exam => {
        const currentStatus = examStatus(exam, now);
        const href = '/dashboard/exams/' + encodeURIComponent(exam.id);
        return <article className={styles.row} key={exam.id}>
          <div className={styles.identity}>
            <div className={styles.titleLine}>
              <h2><Link prefetch={false} href={exam.canManage ? href : href + '/status?from=exam-list'}>{exam.name}<ArrowRight size={15} aria-hidden="true" /></Link></h2>
              <span className="management-badge" data-status={currentStatus}>{statusLabels[currentStatus]}</span>
            </div>
            <div className={styles.meta}><span>#{exam.examCode}</span><span>{ruleLabels[exam.contestRule]}</span><span>{platformLabels[exam.platform]}</span></div>
          </div>
          <div className={styles.timing}>
            <time dateTime={exam.startAt} title="开始时间"><CalendarDays size={15} aria-hidden="true" />{listDate.format(new Date(exam.startAt))}</time>
            <div className={styles.meta}><span title="考试时长"><Clock3 size={14} aria-hidden="true" />{durationLabel(exam.durationMinutes)}</span><span title="考生"><Users size={14} aria-hidden="true" />{exam._count?.candidates || 0} 人</span></div>
          </div>
          <div className={styles.actions}>
            <details name="exam-list-actions">
              <summary><Video size={15} aria-hidden="true" />考试监考<ChevronDown size={13} aria-hidden="true" /></summary>
              <Link prefetch={false} href={href + '/status?from=exam-list'}>考生状态</Link>
              <Link prefetch={false} href={href + '/monitor?from=exam-list'}>视频监考</Link>
              <Link prefetch={false} href={href + '/login?from=exam-list'}>登录请求</Link>
            </details>
            {exam.canManage && <details name="exam-list-actions">
              <summary><PencilLine size={15} aria-hidden="true" />考试管理<ChevronDown size={13} aria-hidden="true" /></summary>
              <Link prefetch={false} href={href + '/settings?from=exam-list'}>编辑考试</Link>
              <Link prefetch={false} href={href + '/settings/rooms?from=exam-list'}>考室管理</Link>
              <Link prefetch={false} href={href + '/settings/candidates?from=exam-list'}>考生管理</Link>
            </details>}
          </div>
        </article>;
      })}
      {!visibleExams.length ? <div className="exam-list-empty" role="status">{loading ? <><LoaderCircle className="spin" size={20} /> 正在加载考试…</> : error ? '暂时无法加载考试' : filtered ? '没有匹配的考试' : '暂无考试'}</div> : null}
    </div>
  </div>;
}
