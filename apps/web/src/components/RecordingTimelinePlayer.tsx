'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { recordingPlaybackParts, type RecordingSegment } from '@/lib/recording-playback';

export function RecordingTimelinePlayer({ segments, windowStart, windowEnd, className, label, pending }: {
  segments: RecordingSegment[];
  windowStart: string;
  windowEnd: string;
  className?: string;
  label?: string;
  pending?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [gapPausedAt, setGapPausedAt] = useState<number | null>(null);
  const [failedSource, setFailedSource] = useState('');
  const gapSince = useRef(0);
  const parts = useMemo(() => recordingPlaybackParts(segments, windowStart, windowEnd), [segments, windowStart, windowEnd]);
  const index = parts.findIndex(part => cursor === null || part.end > cursor);
  const part = parts[index];
  const segment = part?.segment;
  const start = Math.max(part?.start || 0, cursor || 0);
  const durationMs = (part?.end || 0) - start;
  const gap = Boolean(part && !segment);
  const gapPaused = gap && gapPausedAt === start;
  const stable = useRef({ id: '', source: '' });
  if (segment && (stable.current.id !== segment.id || (stable.current.source === failedSource && stable.current.source !== segment.objectPath))) {
    stable.current = { id: segment.id, source: segment.objectPath };
  }
  const source = segment ? stable.current.source : '';

  useEffect(() => {
    if (!gap || gapPaused) return;
    gapSince.current = performance.now();
    const timeout = window.setTimeout(() => setCursor(start + durationMs), durationMs);
    return () => window.clearTimeout(timeout);
  }, [gap, gapPaused, start, durationMs]);

  function goTo(time: number) {
    setGapPausedAt(null);
    setFailedSource('');
    setCursor(time);
  }

  function advance() {
    if (!part) return;
    videoRef.current?.pause();
    goTo(part.end);
  }

  function toggleGap() {
    if (gapPaused) setGapPausedAt(null);
    else {
      const at = Math.min(start + durationMs, start + Math.max(0, performance.now() - gapSince.current));
      setGapPausedAt(at);
      setCursor(at);
    }
  }

  const previous = index < 0 ? parts.length - 1 : index - 1;
  const next = index + 1;
  return <div onClick={event => event.stopPropagation()}>
    {source && segment ? <video
      key={`${segment.id}:${source}:${start}`}
      ref={videoRef}
      className={className}
      src={source}
      aria-label={label}
      style={{ width: '100%', maxHeight: 360, background: '#000' }}
      controls muted playsInline preload="auto"
      onLoadedMetadata={event => {
        const video = event.currentTarget;
        video.currentTime = Math.max(0, (start - Date.parse(segment.startedAt)) / 1000);
        void video.play().catch(() => {});
      }}
      onTimeUpdate={event => {
        if (Date.parse(segment.startedAt) + event.currentTarget.currentTime * 1000 >= part.end) advance();
      }}
      onEnded={advance}
      onError={() => setFailedSource(source)}
    /> : <div className={className} style={{ width: '100%', aspectRatio: '16 / 9', maxHeight: 360, color: '#fff', background: '#000', display: 'grid', placeContent: 'center', textAlign: 'center' }}>
      {part ? <>
        <span>此时段无录制画面 · {Math.ceil(durationMs / 1000)} 秒</span>
        <button type="button" className="button secondary compact-button" onClick={toggleGap}>{gapPaused ? '继续播放' : '暂停'}</button>
      </> : <span>{pending ? '等待服务端保存后续录像' : '播放结束'}</span>}
    </div>}
    {failedSource && failedSource === source ? <div role="alert">该片段暂时无法播放，请刷新录像后重试。</div> : null}
    {parts.length > 1 || !part ? <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
      <button type="button" className="button secondary compact-button" disabled={previous < 0} onClick={() => goTo(parts[previous].start)}>上一段</button>
      <span>{index >= 0 ? `${index + 1} / ${parts.length}` : `${parts.length} 段`}</span>
      {index >= 0 ? <button type="button" className="button secondary compact-button" disabled={next >= parts.length} onClick={() => goTo(parts[next].start)}>下一段</button>
        : <button type="button" className="button secondary compact-button" disabled={!parts.length} onClick={() => goTo(parts[0].start)}>重新播放</button>}
    </div> : null}
  </div>;
}
