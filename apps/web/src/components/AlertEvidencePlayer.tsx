'use client';

import { useRef, useState } from 'react';
import { RecordingTimelinePlayer } from './RecordingTimelinePlayer';
import type { RecordingSegment } from '@/lib/recording-playback';

export interface AlertEvidence {
  windowStart: string;
  windowEnd: string;
  complete: boolean;
  pending: boolean;
  availableSeconds: number;
  segments: RecordingSegment[];
}

export function evidenceStatus(evidence?: AlertEvidence) {
  if (!evidence) return '历史单段录像';
  const seconds = Math.round((Date.parse(evidence.windowEnd) - Date.parse(evidence.windowStart)) / 1000);
  const range = `异常前后各 ${seconds / 2} 秒`;
  if (evidence.complete) return `${range} · 已保存`;
  return `${range} · 已保存 ${Math.min(seconds, Math.floor(evidence.availableSeconds))} / ${seconds} 秒${evidence.pending ? '，正在等待录像保存' : '，部分画面缺失'}`;
}

export function AlertEvidencePlayer({ evidence, fallback, className }: {
  evidence?: AlertEvidence;
  fallback?: string | null;
  className?: string;
}) {
  const stableFallback = useRef('');
  const [failedSource, setFailedSource] = useState('');
  if (fallback && (!stableFallback.current || stableFallback.current === failedSource)) stableFallback.current = fallback;
  const source = fallback ? stableFallback.current : '';
  return <div onClick={event => event.stopPropagation()}>
    {evidence?.segments.length ? <RecordingTimelinePlayer
      segments={evidence.segments}
      windowStart={evidence.windowStart}
      windowEnd={evidence.windowEnd}
      pending={evidence.pending}
      className={className}
      label="异常录像"
    /> : source ? <video className={className} src={source} style={{ width: '100%', maxHeight: 360, background: '#000' }}
      aria-label="异常录像" controls muted playsInline autoPlay preload="metadata" onError={() => setFailedSource(source)} />
      : <div className="muted">{evidence?.pending ? '等待服务端保存录像' : '该时间范围暂无录像'}</div>}
    {source && source === failedSource && !evidence?.segments.length ? <div role="alert">录像暂时无法播放，请刷新后重试。</div> : null}
    <div className="muted">{evidenceStatus(evidence)}</div>
  </div>;
}
