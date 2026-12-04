'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Crosshair, Eye, Video, X } from 'lucide-react';
import { AlertEvidencePlayer, type AlertEvidence } from './AlertEvidencePlayer';
import { groupMonitorAlerts, type GroupableMonitorAlert } from './monitor-alerts';
import { api } from './api';
import Link from 'next/link';
import styles from './MonitorAlertPanel.module.css';

export interface MonitorAlert extends GroupableMonitorAlert {
  candidate: { id: string; name: string | null; teamName: string | null; examNumber: string } | null;
  evidencePath: string | null;
  evidence?: AlertEvidence;
}

function alertTypeText(type: string) {
  const labels: Record<string, string> = {
    CLIENT_OFFLINE: '客户端掉线',
    SECOND_CAMERA_OFFLINE: '第二机位掉线',
    SCREEN_SWITCH: '切屏',
    SCREEN_CAPTURE_LOST: '屏幕采集异常',
    CAMERA_CAPTURE_LOST: '电脑摄像头异常',
    MOBILE_CAMERA_LOST: '第二机位采集异常',
    PROCESS_POLICY: '进程异常',
    NETWORK_POLICY: '网络异常',
    PERIPHERAL_CHANGED: 'USB 外设异常',
    VIRTUAL_MACHINE: '虚拟机',
    MANUAL_NOTE: '人工记录',
    OJ_LOGIN_FAILED: '考试浏览器登录失败'
  };
  return labels[type] || type;
}

function candidateName(candidate: MonitorAlert['candidate']) {
  return candidate?.name || candidate?.teamName || candidate?.examNumber || '未绑定考生';
}

function candidateContext(candidate: MonitorAlert['candidate']) {
  if (!candidate) return '';
  return [candidate.examNumber, candidate.teamName].filter(value => value && value !== candidateName(candidate)).join(' · ');
}

interface Person {
  candidateId: string;
  candidate: NonNullable<MonitorAlert['candidate']>;
  pendingCount: number;
  totalCount: number;
  latestAt: string;
}
interface PeoplePage { people: Person[]; totalPeople: number }
interface EventPage { items: MonitorAlert[]; total: number }
const peoplePageSize = 25;
const eventPageSize = 20;

function useAlertPage<T>(url: string | null, poll = false, revision = '') {
  const [result, setResult] = useState<{ url: string; revision: string; data?: T; error?: string }>();
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!url) return;
    let controller: AbortController | null = null;
    const refresh = async () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const data = await api<T>(url, { signal: request.signal, cache: 'no-store' });
        if (!request.signal.aborted) setResult({ url, revision, data });
      } catch (error) {
        if (!request.signal.aborted) setResult({ url, revision, error: error instanceof Error ? error.message : '异常记录加载失败' });
      } finally { if (controller === request) controller = null; }
    };
    refreshRef.current = refresh;
    void refresh();
    const whenVisible = () => { if (!document.hidden && !controller) void refresh(); };
    const timer = poll ? window.setInterval(whenVisible, 10_000) : undefined;
    if (poll) document.addEventListener('visibilitychange', whenVisible);
    return () => {
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
      refreshRef.current = async () => {};
    };
  }, [url, poll, revision]);
  const current = result?.url === url && result.revision === revision ? result : undefined;
  return { data: current?.data, error: current?.error, refresh: () => refreshRef.current() };
}

function Pagination({ label, page, size, total, change }: {
  label: string; page: number; size: number; total: number; change: (next: number) => void;
}) {
  const pages = Math.ceil(total / size);
  if (pages < 2) return null;
  return <nav className={styles.pager} aria-label={label}>
    <button type="button" disabled={page <= 1} onClick={() => change(page - 1)}>上一页</button>
    <span>第 {page} / {pages} 页</span>
    <button type="button" disabled={page >= pages} onClick={() => change(page + 1)}>下一页</button>
  </nav>;
}

export function MonitorAlertPanel({ sidebar, examId, examName, onAcknowledged, focusCandidate, onClose }: {
  sidebar: boolean;
  examId: string;
  examName: string;
  onAcknowledged: () => Promise<void>;
  focusCandidate: (id: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const [showAll, setShowAll] = useState(false);
  const [page, setPage] = useState(1);
  const [expandedId, setExpandedId] = useState('');
  const [eventPage, setEventPage] = useState(1);
  const [selected, setDetail] = useState<MonitorAlert | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [actionError, setActionError] = useState('');
  const endpoint = `/api/exams/${encodeURIComponent(examId)}/monitor-alerts`;
  const query = endpoint + '?status=' + (showAll ? 'all' : 'pending');
  const people = useAlertPage<PeoplePage>(`${query}&page=${page}&pageSize=${peoplePageSize}`, true);
  const expanded = people.data?.people.find(person => person.candidateId === expandedId);
  const events = useAlertPage<EventPage>(expanded ? `${query}&candidateId=${encodeURIComponent(expandedId)}&page=${eventPage}&pageSize=${eventPageSize}` : null,
    false, expanded ? [expanded.latestAt, expanded.pendingCount, expanded.totalCount].join('/') : '');
  const evidence = useAlertPage<{item: MonitorAlert}>(selected?.candidate ? `${endpoint}?candidateId=${encodeURIComponent(selected.candidate.id)}&alertId=${encodeURIComponent(selected.id)}` : null);
  const detail = selected && (evidence.data ? { ...evidence.data.item, acknowledgedAt: selected.acknowledgedAt || evidence.data.item.acknowledgedAt } : selected);
  const groups = useMemo(() => groupMonitorAlerts(events.data?.items.filter(item => !item.acknowledgedAt) || []), [events.data]);
  const groupByFirst = new Map(groups.filter(group => group.alerts.length > 1).map(group => [group.id, group.alerts]));
  const pendingIds = events.data?.items.filter(item => !item.acknowledgedAt).map(item => item.id) || [];
  const fallback = detail?.evidencePath;
  const error = actionError || (detail ? evidence.error : people.error || events.error);

  useEffect(() => {
    if (people.data) setPage(current => Math.min(current, Math.max(1, Math.ceil(people.data!.totalPeople / peoplePageSize))));
  }, [people.data]);
  useEffect(() => {
    if (events.data) setEventPage(current => Math.min(current, Math.max(1, Math.ceil(events.data!.total / eventPageSize))));
  }, [events.data]);
  function changePage(next: number) {
    setPage(next); setExpandedId(''); setEventPage(1); setActionError('');
  }
  function filter(all: boolean) { setShowAll(all); changePage(1); }
  async function acknowledge(candidateId: string, ids: string[]) {
    if (!ids.length || saving.current) return;
    saving.current = true; setBusy(true); setActionError('');
    try {
      const updated = await api<{ acknowledgedAt: string }>(endpoint, { method: 'POST', body: JSON.stringify({ candidateId, ids }) });
      setDetail(current => current && ids.includes(current.id) ? { ...current, acknowledgedAt: updated.acknowledgedAt } : current);
      await Promise.all([people.refresh(), events.refresh(), onAcknowledged()]);
    } catch (error) { setActionError(error instanceof Error ? error.message : '处理失败，请重试'); }
    finally { saving.current = false; setBusy(false); }
  }

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    if (sidebar) element.show();
    else element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [sidebar]);

  useEffect(() => { if (detail?.id) backButton.current?.focus(); }, [detail?.id]);

  function back() {
    setDetail(null);
    requestAnimationFrame(() => {
      const target = document.getElementById(`inspect-alert-${detail?.id}`) || dialog.current?.querySelector<HTMLButtonElement>('button');
      target?.focus({ preventScroll: true });
    });
  }
  function dismiss() {
    if (detail) back();
    else onClose();
  }

  return <dialog id="exam-monitor-alerts" ref={dialog} className={`monitor-alert-panel ${styles.panel} ${sidebar ? styles.sidebar : styles.fullscreen}`}
    aria-labelledby="monitor-alert-title" onCancel={event => { event.preventDefault(); dismiss(); }}
    onKeyDown={event => {
      if (sidebar && event.key === 'Escape') { event.preventDefault(); dismiss(); }
    }}>
    <header className={styles.header}>
      <div><h2 id="monitor-alert-title">异常处理</h2><p>{examName}</p></div>
      <button type="button" className="button secondary icon-button" title="关闭" aria-label="关闭异常处理" onClick={onClose}><X size={18} /></button>
    </header>
    {error && <p role="alert" className={styles.error}>{error} {(!actionError || evidence.error) && <button type="button" onClick={() => void (detail ? evidence.refresh() : Promise.all([people.refresh(), events.refresh()]))}>重试</button>}</p>}
    {detail ? <div className={styles.detail} key={detail.id}>
      <button ref={backButton} type="button" className="button secondary compact-button" onClick={back}><ArrowLeft size={15} />返回列表</button>
      <section className={styles.detailCard}>
        <h3>{candidateName(detail.candidate)} · {alertTypeText(detail.type)}</h3>
        {candidateContext(detail.candidate) && <p className={styles.meta}>{candidateContext(detail.candidate)}</p>}
        <p className={styles.meta}>{new Date(detail.createdAt).toLocaleString()} · 等级 {detail.severity}/5</p>
        <p className={styles.fullText}>{detail.message || alertTypeText(detail.type)}</p>
        {detail.acknowledgedAt ? <p className={styles.meta}>已处理于 {new Date(detail.acknowledgedAt).toLocaleString()}</p> :
          <button type="button" className="button" disabled={busy} onClick={() => detail.candidate && void acknowledge(detail.candidate.id, [detail.id])}>标记已处理</button>}
      </section>
      <section className={styles.detailCard}><h3>异常录像</h3>
        {!evidence.data ? <p className={styles.meta}>{evidence.error ? '无法读取录像' : '正在读取录像…'}</p> : fallback || detail.evidence ? <AlertEvidencePlayer evidence={detail.evidence} fallback={fallback} /> : <p className={styles.meta}>暂无录像</p>}
      </section>
    </div> : <>
      <div className={styles.toolbar}>
        <div className={styles.filter} aria-label="异常筛选">
          <button type="button" aria-pressed={!showAll} onClick={() => filter(false)}>待处理</button>
          <button type="button" aria-pressed={showAll} onClick={() => filter(true)}>全部</button>
        </div>
        {people.data && <p className={styles.meta}>{showAll ? '涉及' : '待处理'} {people.data.totalPeople} 人</p>}
      </div>
      {!people.data && !people.error && <p className={styles.empty} role="status">正在加载异常提醒…</p>}
      {people.data && <>
        {!people.data.totalPeople && <p className={styles.empty}>{showAll ? '暂无异常提醒' : '暂无待处理异常提醒'}</p>}
        <div className={styles.list}>
          {people.data.people.map(person => {
            const candidate = person.candidate;
            const name = candidateName(candidate);
            const context = candidateContext(candidate);
            const open = expandedId === person.candidateId;
            const recordsId = 'monitor-alert-records-' + person.candidateId;
            return <section className={styles.person} key={person.candidateId}>
              <button type="button" className={styles.personRow} aria-expanded={open} aria-controls={open ? recordsId : undefined} onClick={() => {
                setExpandedId(open ? '' : person.candidateId); setEventPage(1); setActionError('');
              }}>
                {open ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                <span className={styles.identity}><strong>{name}</strong>{context && <small>{context}</small>}</span>
                <span className={styles.counts}><span>异常 {person.totalCount} 条</span>
                  <span className={person.pendingCount ? styles.pending : styles.handled}>待确认 {person.pendingCount}</span>
                </span>
              </button>
              {open && <div id={recordsId} className={styles.records}>
                <div className={styles.recordTools}>
                  {sidebar ? <button type="button" onClick={() => focusCandidate(person.candidateId)}><Crosshair size={14} />定位考生</button>
                    : <Link onClick={onClose} href={`/dashboard/exams/${encodeURIComponent(examId)}/monitor?candidateId=${encodeURIComponent(person.candidateId)}`}><Crosshair size={14} />定位考生</Link>}
                  {pendingIds.length > 1 && <button type="button" disabled={busy} onClick={() => void acknowledge(person.candidateId, pendingIds)}>处理本页待确认（{pendingIds.length}）</button>}
                </div>
                {!events.data && !events.error && <p className={styles.meta} role="status">正在加载异常记录…</p>}
                {events.data?.items.map(alert => {
                  const sameType = groupByFirst.get(alert.id);
                  return <article className={`${styles.card} ${alert.acknowledgedAt ? 'handled' : ''}`} key={alert.id}>
                    <div className={styles.cardTitle}><strong>{alertTypeText(alert.type)}</strong><span className={alert.acknowledgedAt ? styles.handled : styles.pending}>{alert.acknowledgedAt ? '已处理' : '待处理'}</span></div>
                    <span className={styles.meta}><time dateTime={alert.createdAt}>{new Date(alert.createdAt).toLocaleString()}</time> · 等级 {alert.severity}/5</span>
                    <p className={styles.preview}>{alert.message || alertTypeText(alert.type)}</p>
                    <div className={styles.actions}>
                      <button type="button" id={`inspect-alert-${alert.id}`} className={styles.view} onClick={() => {
                        setDetail(alert); focusCandidate(person.candidateId);
                      }}>{alert.evidence?.videoUrl || alert.evidencePath ? <Video size={14} /> : <Eye size={14} />}查看详情</button>
                      {!alert.acknowledgedAt && <button type="button" disabled={busy} onClick={() => void acknowledge(person.candidateId, [alert.id])}>标记已处理</button>}
                      {sameType && sameType.length < pendingIds.length && <button type="button" disabled={busy} onClick={() => void acknowledge(person.candidateId, sameType.map(item => item.id))}>处理本页同类（{sameType.length}）</button>}
                    </div>
                  </article>;
                })}
                {events.data && <Pagination label="异常记录分页" page={eventPage} size={eventPageSize} total={events.data.total} change={setEventPage} />}
              </div>}
            </section>;
          })}
        </div>
        <Pagination label="考生分页" page={page} size={peoplePageSize} total={people.data.totalPeople} change={changePage} />
      </>}
    </>}
  </dialog>;
}
