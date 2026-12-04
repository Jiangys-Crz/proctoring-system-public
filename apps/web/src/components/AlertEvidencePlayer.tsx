'use client';

import { useState } from 'react';
import type { RecordingSegment } from '@/lib/recording-playback';

export interface AlertEvidence {
  windowStart: string;
  windowEnd: string;
  complete: boolean;
  pending: boolean;
  availableSeconds: number;
  segments: RecordingSegment[];
  videoUrl?: string | null;
  legacyFile?: boolean;
}

export function evidenceStatus(evidence?: AlertEvidence) {
  if (!evidence || evidence.legacyFile) return '历史录像';
  const seconds = Math.round((Date.parse(evidence.windowEnd) - Date.parse(evidence.windowStart)) / 1000);
  const range = `异常前后各 ${seconds / 2} 秒`;
  if (evidence.complete) return `${range} · 已保存`;
  return `${range} · 已保存 ${Math.min(seconds, Math.floor(evidence.availableSeconds))} / ${seconds} 秒${evidence.pending ? '，正在等待录像保存' : '，部分画面缺失'}`;
}

export function alertVideoSource(evidence?: AlertEvidence, fallback?: string | null) {
  return evidence ? evidence.videoUrl : fallback;
}

export function AlertEvidencePlayer({ evidence, fallback, className }: {
  evidence?: AlertEvidence;
  fallback?: string | null;
  className?: string;
}) {
  const source = alertVideoSource(evidence, fallback);
  const [failed, setFailed] = useState('');
  const [attempt, setAttempt] = useState(0);
  return <div onClick={event => event.stopPropagation()}>
    {source ? <video key={source + ':' + attempt} className={className} src={source} style={{ width: '100%', maxHeight: 360, background: '#000' }}
      aria-label="异常录像" controls muted playsInline autoPlay preload="metadata" onError={() => setFailed(source)} /> :
      <div className="muted">{evidence?.pending ? '正在等待异常录像保存' : '该时间范围暂无录像'}</div>}
    {source && failed === source && <div role="alert">录像暂时无法播放。 <button className="button secondary compact-button" type="button"
      onClick={() => { setFailed(''); setAttempt(value => value + 1); }}>重新加载</button></div>}
    <div className="muted">{evidenceStatus(evidence)}</div>
  </div>;
}
