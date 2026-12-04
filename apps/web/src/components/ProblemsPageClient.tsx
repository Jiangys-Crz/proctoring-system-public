'use client';

import { formatScore } from '@cwnupaa/proctor-shared';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ArrowRight, Database, LoaderCircle, Plus, RefreshCw, Search, Upload, X } from 'lucide-react';
import { api } from './api';
import { useDashboardListState } from './useDashboardListState';
import { problemTypeLabel } from '@cwnupaa/proctor-shared';

const pageSize = 50;
const defaultPosition = { query: '', cursors: [] as string[] };

type Problem = { id: string; pid: string; title: string; config: Record<string, unknown>; tags: string[]; difficulty: number; score?: number };

export function ProblemsPageClient({ userId }: { userId: string }) {
  const [items, setItems] = useState<Problem[]>([]);
  const [{ query, cursors }, setPosition] = useDashboardListState('dashboard:problems:' + userId, defaultPosition);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [revision, setRevision] = useState(0);
  const before = cursors.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ query, limit: String(pageSize + 1) });
    if (before) params.set('before', before);
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<Problem[]>(`/api/problems?${params}`, { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted) return;
        setItems(result);
        setError('');
        setUpdatedAt(new Date());
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取题库');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [before, query, revision]);

  const refresh = () => setRevision(value => value + 1);
  const setSearch = (value: string) => setPosition({ query: value, cursors: [] });
  const rows = items.slice(0, pageSize);

  return <div className="problems-page grid management-page">
    <div className="management-actions management-page-actions">
      <button className="button secondary" onClick={refresh} disabled={loading}>
        <RefreshCw size={15} className={loading ? 'spin' : ''} />{loading ? '刷新中…' : '刷新'}
      </button>
      <Link className="button secondary" href="/dashboard/problems/import"><Upload size={16} />导入 HydroOJ 题包</Link>
      <Link className="button" href="/dashboard/problems/new"><Plus size={16} />创建题目</Link>
    </div>
    {error ? <div className="card problem-error" role="status">{error}</div> : null}
    <section className="card problems-browser">
      <div className="problems-browser-toolbar">
        <div className={`problems-search${query ? ' has-value' : ''}${loading ? ' is-loading' : ''}`}>
          <span className="problems-search-icon"><Search size={18} /></span>
          <input type="search" aria-label="搜索题库" value={query} onChange={event => setSearch(event.target.value)} placeholder="搜索题号、题目标题或标签" autoComplete="off" spellCheck={false} />
          <span className="problems-search-status" aria-live="polite">{loading ? <><LoaderCircle className="spin" size={14} /> 刷新中</> : query ? '搜索结果' : ''}</span>
          {query ? <button type="button" className="problems-search-clear" onClick={() => setSearch('')} aria-label="清空搜索"><X size={15} /></button> : null}
        </div>
        <div className="problems-count"><span className="problems-count-icon"><Database size={15} /></span><span>本页 <strong>{rows.length}</strong> 道题</span></div>
      </div>
      <div className="problems-list-caption"><span>题目列表</span>{updatedAt ? <small>更新于 {updatedAt.toLocaleTimeString('zh-CN', { hour12: false })}</small> : null}</div>
      <div className="problems-table-wrap"><table className="table hydro-problem-table"><thead><tr><th className="problem-col-index">#</th><th>题目</th><th>题型</th><th>标签</th><th>难度</th><th>分值</th><th></th></tr></thead><tbody>
        {rows.map(problem => {
          const type = problemTypeLabel(String(problem.config?.type || 'default'));
          const tags = Array.isArray(problem.tags) ? problem.tags : [];
          const difficulty = Number(problem.difficulty || 0);
          const score = Number(problem.score);
          return <tr key={problem.id}>
            <td className="problem-col-index"><span className="problem-pid">{problem.pid}</span></td>
            <td><Link className="problem-row-title" href={`/dashboard/problems/${problem.id}`}>{problem.title}</Link><span className="problem-row-subtitle">题号 {problem.pid}</span></td>
            <td><span className="problem-type-badge">{type}</span></td>
            <td><div className="problem-tags">{tags.slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}{!tags.length ? <em>未分类</em> : null}</div></td>
            <td><span className={`problem-difficulty difficulty-${Math.min(5, Math.max(0, difficulty))}`}>{difficulty ? `Lv.${difficulty}` : '—'}</span></td>
            <td><strong className="problem-score">{Number.isFinite(score) && score > 0 ? formatScore(score) : '—'}</strong></td>
            <td className="problem-row-action"><Link href={`/dashboard/problems/${problem.id}`} aria-label={`查看 ${problem.title}`}><ArrowRight size={16} /></Link></td>
          </tr>;
        })}
        {!items.length && !loading && !error ? <tr><td colSpan={7} className="problems-empty"><Database size={24} /><strong>暂无题目</strong><span>题目创建后会自动显示在这里</span></td></tr> : null}
        {!items.length && !loading && error ? <tr><td colSpan={7} className="problems-empty"><RefreshCw size={24} /><strong>暂时无法读取题库</strong><span>请点击刷新重试</span></td></tr> : null}
        {loading && !items.length ? Array.from({ length: 5 }, (_, index) => <tr className="problem-skeleton-row" key={index}><td colSpan={7}><span /></td></tr>) : null}
      </tbody></table></div>
      {cursors.length || items.length > pageSize ? <div className="management-actions">
        <button className="button secondary" disabled={loading || !cursors.length} onClick={() => setPosition(current => ({ ...current, cursors: current.cursors.slice(0, -1) }))}>上一页</button>
        <button className="button secondary" disabled={loading || items.length <= pageSize} onClick={() => {
          const last = rows.at(-1);
          if (last) setPosition(current => ({ ...current, cursors: [...current.cursors, last.id] }));
        }}>下一页</button>
      </div> : null}
    </section>
  </div>;
}
