'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Eye, EyeOff, LoaderCircle, Menu, RefreshCw, Unlink } from 'lucide-react';
import type { ContestLiveResponse, ContestLiveSettingsPatch } from '@/lib/contest-live-settings';
import { api } from './api';
import { startVisiblePolling } from './monitor-polling';
import { readContestAdminSnapshot } from './contest-admin-snapshot';
import { AnalyticsPanel, LiveSettings, MediaPanel, ScenePresets, ScoreboardPanel, SourceStatus, SpotlightPanel, TeamViewPanel, TickerPanel, TitlesPanel, WidgetControls, sourceLabels } from './ContestLivePanels';
import { ContestLiveFloatingPreview } from './ContestLiveFloatingPreview';
import { DashboardBackLink } from './DashboardBackLink';
import { liveManagementHref } from './contest-live-navigation';
import styles from './ContestLiveAdmin.module.css';

const tabs = [
  ['controls', '导播控制'], ['settings', '直播设置'], ['titles', '字幕与广告'], ['teamview', '队伍画面'],
  ['scoreboard', '榜单'], ['ticker', '滚动条'], ['analytics', '赛事分析'], ['spotlight', '焦点队伍'],
  ['presets', '导播预设'], ['media', '媒体素材'], ['log', '数据状态'],
] as const;

type OperationResult = void | Pick<ContestLiveResponse, 'settings'>;
type RefreshResult = { refreshedAt: Date; error: string };

export function ContestLiveAdmin({ examId, examName }: { examId: string; examName: string }) {
  const params = useSearchParams();
  const tab = tabs.find(([slug]) => slug === params?.get('tab'))?.[0] || 'controls';
  const examKey = encodeURIComponent(examId);
  const endpoint = `/api/exams/${examKey}/contest-live`;
  const overlayUrl = `/contest-live/${examKey}`;
  const query = params?.get('q') || '';
  const fromDisplay = params?.get('from') === 'display';
  const adminHref = (tab?: string) => liveManagementHref('contests', { examId, query, tab, fromDisplay });
  const backHref = fromDisplay ? liveManagementHref('displays', { examId, query }) : liveManagementHref('contests', { query });
  const previewUrl = `${overlayUrl}?preview=1`;
  const scoreboardPreviewUrl = `${overlayUrl}?view=scoreboard&preview=1`;
  const [data, setData] = useState<ContestLiveResponse | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [unlinkRetryAt, setUnlinkRetryAt] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [actionError, setActionError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [history, setHistory] = useState<RefreshResult[]>([]);
  const busyRef = useRef(false);
  const requestRevision = useRef(0);
  const pollUrl = tab === 'log' ? endpoint : endpoint + '?view=control';
  const hasFreeze = Boolean(data?.settings.freeze.at);
  const liveUnavailable = busy || !hasFreeze;

  const applyResponse = useCallback((response: ContestLiveResponse) => {
    setData(response);
    setLoadError('');
  }, []);

  useEffect(() => {
    let validated: { revision: number; etag: string | null } | undefined;
    let sourceError = '';
    function record(error: string) {
      setHistory(previous => {
        if (previous[0]?.error === error) return previous;
        return [{ refreshedAt: new Date(), error }, ...previous].slice(0, 20);
      });
    }

    const poller = startVisiblePolling(async signal => {
      if (busyRef.current) return;
      const revision = requestRevision.current;
      try {
        const validator = validated?.revision === revision ? validated.etag : null;
        const snapshot = await readContestAdminSnapshot<ContestLiveResponse>(pollUrl, validator, signal);
        if (signal.aborted || revision !== requestRevision.current) return;
        if (snapshot.changed) {
          validated = { revision, etag: snapshot.etag };
          sourceError = snapshot.data.contest.sourceError || '';
          applyResponse(snapshot.data);
        } else {
          setLoadError('');
        }
        record(sourceError);
      } catch (error) {
        if (signal.aborted || revision !== requestRevision.current) return;
        const message = error instanceof Error ? error.message : '无法读取直播数据';
        setLoadError(message);
        record(message);
      }
    }, 5000);
    return poller.stop;
  }, [applyResponse, pollUrl, reload]);

  async function perform(operation: () => Promise<OperationResult>, message = '已应用到直播') {
    if (busyRef.current) return false;
    busyRef.current = true;
    requestRevision.current += 1;
    setBusy(true);
    setStatus('');
    setActionError('');
    try {
      const result = await operation();
      const response = result && data ? { ...data, settings: result.settings } : await api<ContestLiveResponse>(endpoint, { cache: 'no-store' });
      applyResponse(response);
      setStatus(message);
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '直播操作失败');
      return false;
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  }

  async function patch(settings: ContestLiveSettingsPatch) {
    if (!data) return false;
    const nameChanged = settings.teamNameTemplate !== undefined && settings.teamNameTemplate !== data.settings.teamNameTemplate;
    const message = settings.freeze?.revealed ? '已保存揭晓设置，正在同步榜单'
      : nameChanged ? '已保存 XCPC Live 和 XCPC 大屏的名称模板' : settings.visualConfig ? '已保存本场直播外观' : '已应用到直播';
    const saved = await perform(() => api<Pick<ContestLiveResponse, 'settings'>>(endpoint, { method: 'PATCH', body: JSON.stringify(settings) }), message);
    if (saved && (nameChanged || settings.freeze || settings.scoreboard?.version || settings.teamRotation !== undefined || data.settings.teamRotation)) setReload(value => value + 1);
    return saved;
  }

  async function unlink() {
    const expectedFreezeAt = data?.settings.freeze.at ?? unlinkRetryAt;
    if (!expectedFreezeAt || busyRef.current) return;
    if (hasFreeze && !window.confirm('解绑本场 XCPC Live？公开直播和 OBS 链接将停止访问，导播设置和预设会保留。')) return;
    try {
      const saved = await perform(() => api<Pick<ContestLiveResponse, 'settings'>>(endpoint, {
        method: 'PATCH', body: JSON.stringify({ freeze: { at: null }, expectedFreezeAt }),
      }), '已解绑 XCPC Live');
      setUnlinkRetryAt(saved ? null : expectedFreezeAt);
      if (saved) setShowPreview(false);
    } finally {
      setReload(value => value + 1);
    }
  }

  return <div className={`grid management-page ${styles.liveWorkspace}`}>
    <header className={styles.header}>
      <div>
        <DashboardBackLink href={backHref}>{fromDisplay ? '返回 XCPC 大屏管理' : '返回 XCPC 直播列表'}</DashboardBackLink>
        <h1>{examName} · XCPC Live</h1>
        {data && <p className={styles.status}>{sourceLabels[data.contest.exam.source]}{data.contest.exam.frozen ? ' · 已封榜' : ''}</p>}
      </div>
      <div className={styles.actions}>
        <button type="button" className="button secondary" disabled={busy} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} aria-hidden="true" />刷新数据</button>
        <button type="button" className="button secondary" disabled={!hasFreeze} aria-pressed={hasFreeze && showPreview} onClick={() => setShowPreview(value => !value)}>
          {hasFreeze && showPreview ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}{hasFreeze && showPreview ? '收起预览' : '嵌入预览'}
        </button>
        {data?.settings.freeze.at && <button type="button" className="button secondary"
          disabled={busy || data.settings.freeze.revealed || Date.parse(data.settings.freeze.at) > Date.now()}
          onClick={() => patch({ freeze: { revealed: true } })}>揭晓直播榜单</button>}
        {hasFreeze ? <a className="button" href={previewUrl} target="_blank" rel="noreferrer"><ExternalLink size={16} aria-hidden="true" />打开直播预览</a> : <button type="button" className="button" disabled><ExternalLink size={16} aria-hidden="true" />打开直播预览</button>}
        {hasFreeze ? <a className="button secondary" href={scoreboardPreviewUrl} target="_blank" rel="noreferrer"><ExternalLink size={16} aria-hidden="true" />打开 XCPC 大屏</a> : <button type="button" className="button secondary" disabled><ExternalLink size={16} aria-hidden="true" />打开 XCPC 大屏</button>}
        {(hasFreeze || unlinkRetryAt) && <button type="button" className="button secondary" disabled={busy} onClick={() => void unlink()}><Unlink size={16} aria-hidden="true" />{hasFreeze ? '解绑 XCPC Live' : '重试断开 XCPC Live 连接'}</button>}
      </div>
    </header>
    <nav className={styles.tabs} aria-label="XCPC Live" data-open={menuOpen || undefined}>
      <button className={styles.tabMenu} type="button" aria-controls="contest-live-navigation"
        aria-expanded={menuOpen} aria-label="XCPC Live 导航" onClick={() => setMenuOpen(value => !value)}><Menu size={22} aria-hidden /></button>
      <Link className={styles.liveBrand} href={adminHref()}>XCPC Live</Link>
      <div className={styles.tabLinks} id="contest-live-navigation">
        {tabs.map(([slug, label]) => <Link key={slug} href={adminHref(slug)} scroll={false}
          onClick={() => setMenuOpen(false)} aria-current={tab === slug ? 'page' : undefined}>{label}</Link>)}
      </div>
    </nav>
    {(loadError || actionError) && <div className="exam-editor-error" role="alert">{actionError || loadError}</div>}
    {data?.contest.sourceError && <div className="exam-editor-error" role="alert">数据源异常：{data.contest.sourceError}</div>}
    <p className={styles.status} role="status">{busy ? '正在应用 XCPC Live 操作…'
      : status === '已保存揭晓设置，正在同步榜单' && data?.settings.freeze.revealed && !data.contest.exam.frozen && !data.contest.sourceError
        ? '已揭晓直播榜单' : status}</p>
    {hasFreeze && showPreview && <ContestLiveFloatingPreview examId={examId} src={previewUrl} close={() => setShowPreview(false)} />}
    {!data && !loadError && <div className="card" role="status"><LoaderCircle size={17} aria-hidden="true" className="spin" /> 正在读取 XCPC Live</div>}
    {data && <>
      {!hasFreeze && tab !== 'settings' && <div className={`card ${styles.panel}`}>
        <p>设置直播封榜时间后即可使用导播和直播预览。</p>
        <div><Link className="button" href={`${adminHref('settings')}#live-freeze`} scroll={false}>设置封榜时间</Link></div>
      </div>}
      {tab === 'controls' && <WidgetControls response={data} patch={patch} busy={liveUnavailable} />}
      {tab === 'settings' && <LiveSettings response={data} overlayUrl={overlayUrl} endpoint={endpoint} patch={patch} perform={perform} busy={busy} />}
      {tab === 'scoreboard' && <ScoreboardPanel response={data} patch={patch} busy={liveUnavailable} />}
      {tab === 'titles' && <TitlesPanel settings={data.settings} patch={patch} busy={liveUnavailable} />}
      {tab === 'ticker' && <TickerPanel settings={data.settings} patch={patch} busy={liveUnavailable} />}
      {tab === 'teamview' && <TeamViewPanel response={data} patch={patch} busy={liveUnavailable} />}
      {tab === 'spotlight' && <SpotlightPanel response={data} patch={patch} busy={liveUnavailable} />}
      {tab === 'analytics' && <AnalyticsPanel response={data} patch={patch} busy={liveUnavailable} />}
      {tab === 'presets' && <ScenePresets endpoint={endpoint} perform={perform} busy={busy} canApply={hasFreeze} />}
      {tab === 'media' && <MediaPanel response={data} endpoint={endpoint} perform={perform} busy={busy} />}
      {tab === 'log' && <SourceStatus response={data} history={history} />}
    </>}
  </div>;
}
