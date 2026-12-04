'use client';

import { useEffect, useState } from 'react';
import { api } from './api';

type HistoryPage = {
  items: {
    id: string;
    lateAdmission: boolean;
    status: 'APPROVED' | 'REJECTED';
    createdAt: string;
    reviewedAt: string | null;
    reviewMode: 'AUTO' | 'MANUAL' | null;
    reviewer: string | null;
    memberName: string | null;
    rejectReason: string | null;
    candidate: { id: string; name: string | null; teamName: string | null; examNumber: string };
  }[];
  more: boolean;
};

const formatTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false });

export function LoginRequestHistory({ examId, roomId, refresh, roomNames }: {
  examId: string;
  roomId: string;
  refresh: number;
  roomNames: ReadonlyMap<string, string[]>;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [data, setData] = useState<HistoryPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const before = cursors.at(-1);

  useEffect(() => {
    const params = new URLSearchParams({ examId, view: 'processed' });
    if (roomId !== '__all') params.set('roomId', roomId);
    if (before) params.set('before', before);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const page = await api<HistoryPage>(`/api/login-requests?${params}`, { signal: controller.signal, cache: 'no-store' });
        if (!controller.signal.aborted) {
          setData(page);
          setError('');
        }
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '加载审核记录失败');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          if (!before) timer = setTimeout(() => void load(), 6_000);
        }
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [examId, roomId, before, refresh]);

  return <>
    <h3>已处理请求</h3>
    {error ? <div className="muted" role="alert">{error}</div> : null}
    {loading ? <p className="muted">正在加载审核记录…</p> : null}
    {data?.items.map(item => {
      const { candidate } = item;
      const identity = candidate.teamName || candidate.name || candidate.examNumber;
      const result = item.status === 'REJECTED' ? '已拒绝' : item.lateAdmission ? '已允许继续考试' : '已通过';
      const attribution = item.reviewMode === 'AUTO' ? '自动通过'
        : item.reviewer ? `审核人 ${item.reviewer}` : '审核人未记录';
      const timestamp = item.reviewedAt || item.createdAt;
      return (
        <div className="request-row request-history-row" key={item.id}>
          <div className="request-row-main">
            <strong>{identity}{candidate.teamName && item.memberName ? ` · ${item.memberName}` : ''}</strong>
            <span>{item.lateAdmission ? '迟到登录 · ' : ''}考号 {candidate.examNumber}{roomId === '__all' ? ` · ${roomNames.get(candidate.id)?.join('、') || '未分配'}` : ''}</span>
            <span>{formatTime.format(new Date(timestamp))}{item.rejectReason ? ` · ${item.rejectReason}` : ''}</span>
          </div>
          <div className="request-row-main">
            <strong>{result}</strong>
            <span>{attribution}</span>
          </div>
        </div>
      );
    })}
    {!loading && !error && !data?.items.length ? <div className="muted">暂无已处理的登录请求</div> : null}
    {before || data?.more ? <div className="request-head-actions">
      <button type="button" className="button secondary" disabled={!before || loading} onClick={() => {
        setLoading(true);
        setCursors(current => current.slice(0, -1));
      }}>上一页</button>
      <button type="button" className="button secondary" disabled={!data?.more || loading} onClick={() => {
        const last = data?.items.at(-1);
        if (last) { setLoading(true); setCursors(current => [...current, last.id]); }
      }}>下一页</button>
    </div> : null}
  </>;
}
