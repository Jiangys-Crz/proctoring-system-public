'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Eye, Video, X } from 'lucide-react';
import { AlertEvidencePlayer, type AlertEvidence } from './AlertEvidencePlayer';
import { groupMonitorAlerts, type GroupableMonitorAlert } from './monitor-alerts';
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

function candidateName(alert: MonitorAlert) {
  return alert.candidate?.teamName || alert.candidate?.name || alert.candidate?.examNumber || '未绑定考生';
}

type AlertGroup = ReturnType<typeof groupMonitorAlerts<MonitorAlert>>[number];

export function MonitorAlertPanel({ sidebar, examName, alerts, pendingGroups, busy, error, acknowledge, focusCandidate, onClose }: {
  sidebar: boolean;
  examName: string;
  alerts: MonitorAlert[];
  pendingGroups: AlertGroup[];
  busy: boolean;
  error: string;
  acknowledge: (ids: string[]) => Promise<void>;
  focusCandidate: (id: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const [showAll, setShowAll] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  const [detailId, setDetailId] = useState('');
  const handled = useMemo(() => alerts.filter(alert => alert.acknowledgedAt), [alerts]);
  const groups = useMemo(() => showAll ? [...pendingGroups, ...groupMonitorAlerts(handled)] : pendingGroups, [showAll, pendingGroups, handled]);
  const detail = alerts.find(alert => alert.id === detailId);
  const fallback = detail?.evidence?.segments[0]?.objectPath || detail?.evidencePath;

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

  useEffect(() => { if (detailId) backButton.current?.focus(); }, [detailId]);

  function back() {
    setDetailId('');
    requestAnimationFrame(() => {
      const target = document.getElementById(`inspect-alert-${detailId}`) || dialog.current?.querySelector<HTMLButtonElement>('button');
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
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {detail ? <div className={styles.detail} key={detail.id}>
      <button ref={backButton} type="button" className="button secondary compact-button" onClick={back}><ArrowLeft size={15} />返回列表</button>
      <section className={styles.detailCard}>
        <h3>{candidateName(detail)} · {alertTypeText(detail.type)}</h3>
        <p className={styles.meta}>{new Date(detail.createdAt).toLocaleString()} · 等级 {detail.severity}/5</p>
        <p className={styles.fullText}>{detail.message || alertTypeText(detail.type)}</p>
        {detail.acknowledgedAt ? <p className={styles.meta}>已处理于 {new Date(detail.acknowledgedAt).toLocaleString()}</p> :
          <button type="button" className="button" disabled={busy} onClick={() => void acknowledge([detail.id])}>标记已处理</button>}
      </section>
      <section className={styles.detailCard}><h3>异常录像</h3>
        {fallback || detail.evidence ? <AlertEvidencePlayer evidence={detail.evidence} fallback={fallback} /> : <p className={styles.meta}>暂无录像</p>}
      </section>
    </div> : <>
      <div className={styles.toolbar}>
        <div className={styles.filter} aria-label="异常筛选">
          <button type="button" aria-pressed={!showAll} onClick={() => setShowAll(false)}>待处理</button>
          <button type="button" aria-pressed={showAll} onClick={() => setShowAll(true)}>全部</button>
        </div>
        <p className={styles.meta}>待处理 {pendingGroups.length} 组（{alerts.length - handled.length} 条记录） · 已处理 {handled.length} 条</p>
      </div>
      <p className={styles.hint}>最多显示 80 条。待处理优先，同一考生 15 分钟内的同类异常合并显示。</p>
      <div className={styles.list}>
        {groups.flatMap(group => {
          const expanded = expandedGroups.includes(group.id);
          return (expanded ? group.alerts : group.alerts.slice(0, 1)).map((alert, index) => {
            const grouped = index === 0 && group.alerts.length > 1;
            return <article className={`${styles.card} ${alert.acknowledgedAt ? 'handled' : ''}`} key={alert.id}>
              <div className={styles.cardTitle}><strong title={candidateName(alert)}>{candidateName(alert)}</strong>
                <span className={alert.acknowledgedAt ? styles.handled : styles.pending}>{alert.acknowledgedAt ? '已处理' : '待处理'}</span>
              </div>
              <span className={styles.meta}>{alertTypeText(alert.type)} · 等级 {alert.severity}/5</span>
              <p className={styles.preview}>{alert.message || alertTypeText(alert.type)}</p>
              <time className={styles.meta} dateTime={alert.createdAt}>{new Date(alert.createdAt).toLocaleString()}</time>
              <div className={styles.group}>{grouped && <>
                <span>同类异常 {group.alerts.length} 次</span>
                <button type="button" aria-expanded={expanded} onClick={() => setExpandedGroups(ids => expanded ? ids.filter(id => id !== group.id) : [...ids, group.id])}>
                  {expanded ? '收起重复记录' : `展开其余 ${group.alerts.length - 1} 条`}
                </button>
              </>}</div>
              <footer className={styles.actions}>
                <button type="button" id={`inspect-alert-${alert.id}`} className={styles.view} onClick={() => {
                  setDetailId(alert.id);
                  if (alert.candidate) focusCandidate(alert.candidate.id);
                }}>{alert.evidence?.segments.length || alert.evidencePath ? <Video size={14} /> : <Eye size={14} />}查看详情</button>
                {!alert.acknowledgedAt && <button type="button" disabled={busy} onClick={() => void acknowledge([alert.id])}>标记已处理</button>}
                {grouped && !alert.acknowledgedAt && <button type="button" disabled={busy} aria-label="本组全部标记已处理" onClick={() => void acknowledge(group.alerts.map(item => item.id))}>处理整组</button>}
              </footer>
            </article>;
          });
        })}
      </div>
      {!groups.length && <p className={styles.empty}>{showAll ? '暂无异常提醒' : '暂无待处理异常提醒'}</p>}
    </>}
  </dialog>;
}
