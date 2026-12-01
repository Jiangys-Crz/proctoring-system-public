'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, Building2, CheckCircle2, ChevronLeft, ChevronRight, Clock3, ExternalLink, Pencil, RefreshCw, Search } from 'lucide-react';
import type { ReactionBrandingView } from '@/lib/reaction-branding-contract';
import { api } from './api';
import styles from './ReactionBrandingPanel.module.css';

const endpoint = '/api/settings/reaction-branding';
const pageSize = 24;
const syncTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
type Organization = ReactionBrandingView['organizations'][number];

function organizationLabel(item: Organization) {
  return item.kind === 'school' ? `${item.universityName} · ${item.name}` : item.name;
}

function DefaultLogo({ data, busy, save }: {
  data: ReactionBrandingView;
  busy: boolean;
  save: (id: string | null) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState('');
  const options = new Map<string, Organization>();
  for (const org of data.organizations) {
    if (!options.has(org.logoId)) options.set(org.logoId, org);
  }
  const current = options.get(data.defaultBadge.logoId || '');
  return <section className={styles.defaultLogo} aria-label="默认标识">
    <img src={data.defaultBadge.previewUrl + '?size=thumbnail'} alt="当前默认标识" width="40" height="40" />
    <div className={styles.defaultBody}>
      <h3>默认标识</h3>
      {editing ? <form className={styles.defaultForm} onSubmit={async event => {
        event.preventDefault();
        if (await save(selected || null)) setEditing(false);
      }}>
        <select aria-label="选择默认标识" value={selected} disabled={busy} onChange={event => setSelected(event.target.value)}>
          <option value="">通用占位图</option>
          {Array.from(options, ([id, org]) => <option key={id} value={id}>{organizationLabel(org)}</option>)}
        </select>
        <button className="button compact-button" type="submit" disabled={busy}>保存</button>
        <button className="button secondary compact-button" type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button>
      </form> : <p>组织未匹配时显示{current ? `「${organizationLabel(current)}」的 LOGO` : '通用占位图'}。</p>}
    </div>
    {!editing && <button type="button" className="button secondary compact-button" disabled={busy || !data.syncedAt} onClick={() => {
      setSelected(current?.logoId || ''); setEditing(true);
    }}><Pencil size={14} aria-hidden="true" />更改</button>}
  </section>;
}

export function ReactionBrandingPanel() {
  const [data, setData] = useState<ReactionBrandingView>();
  const [busy, setBusy] = useState<'load' | 'sync' | 'save' | null>('load');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    const request = new AbortController();
    api<ReactionBrandingView>(endpoint, { signal: request.signal, cache: 'no-store' })
      .then(value => { if (!request.signal.aborted) setData(value); })
      .catch(cause => { if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : '组织目录加载失败'); })
      .finally(() => { if (!request.signal.aborted) setBusy(null); });
    return () => request.abort();
  }, []);

  async function update(action: 'sync' | 'save', id?: string | null) {
    if (busy) return false;
    setBusy(action); setError(''); setMessage('');
    try {
      const result = await api<ReactionBrandingView>(endpoint, action === 'sync'
        ? { method: 'POST', body: '{}', timeoutMs: 600_000 }
        : { method: 'PATCH', body: JSON.stringify({ defaultLogoId: id }) });
      setData(result);
      setMessage(action === 'sync' ? `组织目录已同步，共 ${result.organizations.length} 个组织。` : '默认标识已保存。');
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : action === 'sync' ? '同步失败，请重试。' : '默认标识保存失败。');
      return false;
    } finally { setBusy(null); }
  }

  const keyword = search.trim().toLocaleLowerCase();
  const matches = (data?.organizations || []).filter(org => organizationLabel(org).toLocaleLowerCase().includes(keyword));
  const pages = Math.ceil(matches.length / pageSize);
  const currentPage = Math.max(1, Math.min(page, pages));
  const visible = matches.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  return <div className={styles.panel}>
    <header className={styles.header}>
      <div>
        <h2>组织管理</h2>
        <p>从<a href="https://example.org" target="_blank" rel="noreferrer">协会官网<ExternalLink size={12} aria-hidden="true" /></a>同步学校、学院和组织 LOGO。</p>
      </div>
      <button className="button" type="button" disabled={busy !== null} onClick={() => void update('sync')}>
        <RefreshCw size={16} className={busy === 'sync' ? styles.spin : ''} aria-hidden="true" />{busy === 'sync' ? '同步中…' : '同步组织'}
      </button>
    </header>
    {error && <div className={styles.error} role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</div>}
    {message && <div className={styles.success} role="status"><CheckCircle2 size={16} aria-hidden="true" />{message}</div>}
    {data && <DefaultLogo key={data.syncedAt || 'initial'} data={data} busy={busy !== null} save={id => update('save', id)} />}
    <section aria-label="组织目录" aria-busy={busy === 'load'} className={styles.directory}>
      <div className={styles.toolbar}>
        <div className={styles.directoryMeta}>
          <div className={styles.directoryTitle}><h3>组织目录</h3>{data && <span>{keyword ? `${matches.length} / ${data.organizations.length}` : data.organizations.length}</span>}</div>
          {data && <p className={styles.time}><Clock3 size={13} aria-hidden="true" />{data.syncedAt ? <>上次同步 <time dateTime={data.syncedAt}>{syncTime.format(new Date(data.syncedAt))}</time></> : '尚未同步'}</p>}
        </div>
        <label className={styles.search}><Search size={16} aria-hidden="true" /><input type="search" aria-label="搜索组织" placeholder="搜索学校或学院" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></label>
      </div>
      {visible.length ? <ul className={styles.grid}>
        {visible.map(org => <li key={JSON.stringify([org.kind, org.universityName, org.name])}>
          <span className={styles.logo}><img src={org.previewUrl + '?size=thumbnail'} alt={`${org.name} LOGO`} loading="lazy" decoding="async" width="48" height="48" /></span>
          <div className={styles.cardText}><strong>{org.name}</strong><small>{org.kind === 'school' ? `学院 · ${org.universityName}` : '学校'}</small></div>
        </li>)}
      </ul> : <div className={styles.empty}><Building2 size={26} aria-hidden="true" />
        <p>{busy === 'load' ? '正在加载组织目录…' : error && !data ? '组织目录暂不可用' : keyword ? '没有匹配的学校或学院' : data?.syncedAt ? '官网目录中暂无可同步的组织 LOGO' : '点击「同步组织」获取官网组织目录'}</p>
      </div>}
      {pages > 1 && <nav aria-label="组织目录分页" className={styles.pagination}>
        <button type="button" aria-label="上一页" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={16} /></button>
        <span aria-live="polite">{currentPage} / {pages}</span>
        <button type="button" aria-label="下一页" disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}><ChevronRight size={16} /></button>
      </nav>}
    </section>
  </div>;
}
