'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Download, RefreshCw, Trash2 } from 'lucide-react';
import { FileCleanupStatus } from './FileCleanupStatus';
import { api } from './api';
import { AlertEvidencePlayer, alertVideoSource, evidenceStatus, type AlertEvidence } from './AlertEvidencePlayer';
import { RecordingTimelinePlayer } from './RecordingTimelinePlayer';
import type { RecordingSegment } from '@/lib/recording-playback';
import { RECORDING_RETENTION_DAYS } from '@/lib/recording-retention-policy';

interface RecordingItem {
  id: string;
  name: string;
  message: string;
  type: string;
  objectPath: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
  evidence?: AlertEvidence;
}

interface RecordingCandidate {
  id: string;
  name: string | null;
  teamName: string | null;
  examNumber: string;
  seatNo: string;
  recordingCount: number;
  fullRecordingCount: number;
  hasFullRecordings: boolean;
  recordings: RecordingItem[];
}

interface RecordingRoom {
  id: string;
  name: string;
  recordingCount: number;
  fullRecordingCount: number;
  hasFullRecordings: boolean;
  candidates: RecordingCandidate[];
}

interface RecordingExam {
  canDelete: boolean; mediaCount: number; bytes: number; cleanupPending: number; cleanupFailed: number;
  id: string;
  name: string;
  startAt: string;
  endAt: string;
  recordingCount: number;
  fullRecordingCount: number;
  hasFullRecordings: boolean;
  fullRecordingNextExpiry: string | null;
  rooms: RecordingRoom[];
}

interface RecordingPage {
  items: RecordingItem[];
  total: number;
  page: number;
  pageSize: number;
}

const RECORDING_PAGE_SIZE = 20;
const channelNames: Record<string, string> = { DESKTOP_SCREEN: '电脑屏幕', DESKTOP_CAMERA: '电脑前置摄像头', MOBILE_CAMERA: '第二机位' };

type FullRecordingTrack = {
  id: string;
  memberName: string | null;
  channel: string;
  windowStart: string;
  windowEnd: string;
  ready: boolean;
  videoUrl: string | null;
};

function fullRecordingUrl(examId: string, scope: { roomId?: string; candidateId?: string }) {
  const query = new URLSearchParams({ examId });
  if (scope.roomId) query.set('roomId', scope.roomId);
  if (scope.candidateId) query.set('candidateId', scope.candidateId);
  return `/api/recordings/full?${query}`;
}

function FullRecordingTracks({ examId, candidateId }: { examId: string; candidateId: string }) {
  const [tracks, setTracks] = useState<FullRecordingTrack[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');
  const requestRef = useRef<AbortController | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);
  async function load() {
    if (requestRef.current) return;
    const request = new AbortController();
    requestRef.current = request;
    try {
      const data = await api<FullRecordingTrack[]>(fullRecordingUrl(examId, { candidateId }), { signal: request.signal });
      if (!request.signal.aborted) { setTracks(data); setError(''); }
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : '完整录像加载失败');
    } finally { if (requestRef.current === request) requestRef.current = null; }
  }
  const selected = tracks?.find(track => track.id === selectedId);
  const [previewId, setPreviewId] = useState('');
  const showPreview = !!selected && !selected.ready && (!selected.videoUrl || previewId === selected.id);
  const [preview, setPreview] = useState<{ id: string; segments: RecordingSegment[] } | null>(null);
  useEffect(() => {
    if (!selected || !showPreview) return;
    const request = new AbortController();
    const url = fullRecordingUrl(examId, { candidateId }) + '&trackId=' + encodeURIComponent(selected.id) + '&preview=1';
    void api<FullRecordingTrack & { segments: RecordingSegment[] }>(url, { signal: request.signal }).then(data => {
      if (request.signal.aborted) return;
      if (data.ready) setTracks(current => current?.map(track => track.id === data.id ? data : track) || null);
      else setPreview({ id: data.id, segments: data.segments });
    }).catch(cause => { if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : '录像预览加载失败'); });
    return () => request.abort();
  }, [examId, candidateId, selected, showPreview]);
  return <article className="card grid">
    <div><b>整场录像</b> <button type="button" className="button secondary compact-button" onClick={() => void load()}>{tracks ? '刷新录像' : '加载录像列表'}</button></div>
    {error ? <div role="alert">{error}</div> : null}
    {tracks ? <div className="management-actions">{tracks.map(track => <button key={track.id} className="button secondary compact-button" type="button"
      aria-pressed={selectedId === track.id} onClick={() => setSelectedId(track.id)}>{channelNames[track.channel] || track.channel}{track.memberName ? ` · ${track.memberName}` : ''} · {track.ready ? '已归档' : '录制或归档中'}</button>)}</div> : null}
    {tracks?.length === 0 ? <div className="muted">暂无整场录像</div> : null}
    {selected?.videoUrl && !showPreview ? <>
      <video key={selected.id} aria-label={channelNames[selected.channel] || selected.channel} controls playsInline preload="metadata" src={selected.videoUrl}
        style={{ width: '100%', maxHeight: '65vh', background: '#000' }} />
      {selected.ready && <div><a className="button secondary compact-button" download href={selected.videoUrl + '&download=1'}><Download size={16} />下载本路 MP4</a></div>}
    </> : null}
    {selected && !selected.ready ? <>
      <p className="muted">{selected.videoUrl ? '新增画面正在归档，可播放上一版整场录像。' : '整场 MP4 正在录制或归档，可先预览已保存的画面。'}</p>
      {selected.videoUrl && <div><button type="button" className="button secondary compact-button" onClick={() => setPreviewId(showPreview ? '' : selected.id)}>
        {showPreview ? '播放上一版整场录像' : '预览新增画面'}
      </button></div>}
      {showPreview && preview?.id === selected.id && preview.segments.length ? <RecordingTimelinePlayer key={selected.id} segments={preview.segments} windowStart={selected.windowStart}
        windowEnd={selected.windowEnd} label={channelNames[selected.channel] || selected.channel} /> : null}
    </> : null}
  </article>;
}

function displayCandidate(candidate: RecordingCandidate) {
  return candidate.teamName || candidate.name || candidate.examNumber;
}

function safeName(value: string) {
  const name = value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').trim();
  return !name || name === '.' || name === '..' ? '未命名' : name;
}

function fileExt(url: string) {
  const pathname = new URL(url, window.location.href).pathname;
  const match = pathname.match(/\.[a-z0-9]+$/i);
  return match?.[0] || '.webm';
}

export function RecordingsPageClient({ examId }: { examId: string }) {
  const [exams, setExams] = useState<RecordingExam[]>([]);
  const selectedExamId = examId;
  const listRequest = useRef<AbortController | null>(null);
  const candidateRequest = useRef<AbortController | null>(null);
  const archiveRequest = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const query = useSearchParams();
  const selectedRoomId = query?.get('roomId') || '';
  const selectedCandidateId = query?.get('candidateId') || '';
  const [selectedExportKeys, setSelectedExportKeys] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [loadingCandidateId, setLoadingCandidateId] = useState('');
  const [loadedVideoIds, setLoadedVideoIds] = useState<string[]>([]);
  const [recordingPage, setRecordingPage] = useState(1);
  const [candidatePage, setCandidatePage] = useState<{ examId: string; candidateId: string; result: RecordingPage } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function load() {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setLoading(true);
    setError('');
    try {
      const items = await api<RecordingExam[]>(`/api/recordings?examId=${encodeURIComponent(examId)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setExams(items);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => {
      listRequest.current?.abort();
      candidateRequest.current?.abort();
      archiveRequest.current?.abort();
    };
  }, [examId]);

  const selectedExam = useMemo(() => exams.find((exam) => exam.id === selectedExamId) || null, [exams, selectedExamId]);
  const selectedRoom = useMemo(() => selectedExam?.rooms.find((room) => room.id === selectedRoomId) || null, [selectedExam, selectedRoomId]);
  const candidateSummary = selectedRoom?.candidates.find(candidate => candidate.id === selectedCandidateId);
  const details = candidatePage?.examId === examId && candidatePage.candidateId === selectedCandidateId ? candidatePage.result : null;
  const selectedCandidate = candidateSummary && details
    ? { ...candidateSummary, recordings: details.items, recordingCount: details.total }
    : candidateSummary;

  useEffect(() => {
    if (!selectedCandidateId || !selectedCandidate?.recordings.some((item) => item.evidence?.pending)) return;
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy) return;
      busy = true;
      void loadCandidateRecordings(selectedCandidateId, { page: recordingPage })
        .catch((err) => setError(err instanceof Error ? err.message : '录像刷新失败'))
        .finally(() => { busy = false; });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [examId, selectedCandidateId, recordingPage, selectedCandidate?.recordings.some((item) => item.evidence?.pending)]);

  async function loadCandidateRecordings(candidateId: string, options: { loadAll?: boolean; page?: number; signal?: AbortSignal } = {}) {
    const loadAll = options.loadAll === true;
    const page = options.page || 1;
    const controller = loadAll ? null : new AbortController();
    if (controller) {
      candidateRequest.current?.abort();
      candidateRequest.current = controller;
      setLoadingCandidateId(candidateId);
    }
    const signal = controller?.signal || options.signal;
    try {
      const suffix = loadAll ? '&all=1' : `&page=${page}&pageSize=${RECORDING_PAGE_SIZE}`;
      const result = await api<RecordingPage>(`/api/recordings?examId=${encodeURIComponent(examId)}&candidateId=${encodeURIComponent(candidateId)}${suffix}`, { signal });
      if (controller && !controller.signal.aborted) {
        setCandidatePage({ examId, candidateId, result });
      }
      return result.items;
    } catch (error) {
      if (controller?.signal.aborted) return [];
      throw error;
    } finally {
      if (controller && candidateRequest.current === controller) {
        candidateRequest.current = null;
        if (!controller.signal.aborted) setLoadingCandidateId('');
      }
    }
  }

  function pushSelection(roomId = '', candidateId = '', replace = false) {
    const url = new URL(window.location.href);
    url.searchParams.delete('examId');
    for (const [key,value] of [['roomId',roomId],['candidateId',candidateId]]) { if (value) url.searchParams.set(key,value); else url.searchParams.delete(key); }
    if (replace) window.history.replaceState(null,'',url);
    else window.history.pushState(null,'',url);
  }
  useEffect(() => {
    setSelectedExportKeys([]); setLoadedVideoIds([]); setRecordingPage(1);
    if (selectedCandidateId) void loadCandidateRecordings(selectedCandidateId, { page: 1 }).catch(err => setError(err instanceof Error ? err.message : '录像加载失败'));
    return () => candidateRequest.current?.abort();
  }, [examId, selectedRoomId, selectedCandidateId]);

  function toggleExportKey(key: string, checked: boolean) {
    setSelectedExportKeys((keys) => (checked ? Array.from(new Set([...keys, key])) : keys.filter((item) => item !== key)));
  }

  type CandidateContext = { exam: RecordingExam; room: RecordingRoom; candidate: RecordingCandidate };
  type ExportEntry = CandidateContext & { recording: RecordingItem };

  async function* entriesForContexts(contexts: CandidateContext[], signal: AbortSignal) {
    // One candidate catalog at a time. Its signed URLs are fetched just before
    // consuming them, rather than expiring while earlier exam records download.
    for (const context of contexts) {
      signal.throwIfAborted();
      const recordings = await loadCandidateRecordings(context.candidate.id, { loadAll: true, signal });
      for (const recording of recordings) yield { ...context, recording };
    }
  }

  function contextsForExam(exam: RecordingExam) {
    return exam.rooms.flatMap((room) => room.candidates.map((candidate) => ({ exam, room, candidate })));
  }

  function contextsForRoom(exam: RecordingExam, room: RecordingRoom) {
    return room.candidates.map((candidate) => ({ exam, room, candidate }));
  }

  function currentSelectedEntries(signal: AbortSignal) {
    if (selectedCandidate && selectedRoom && selectedExam) {
      return selectedCandidate.recordings
        .filter((recording) => selectedExportKeys.includes(`recording:${recording.id}`))
        .map((recording) => ({ exam: selectedExam, room: selectedRoom, candidate: selectedCandidate, recording }));
    }
    if (selectedRoom && selectedExam) {
      return entriesForContexts(contextsForRoom(selectedExam, selectedRoom).filter(({ candidate }) => selectedExportKeys.includes(`candidate:${candidate.id}`)), signal);
    }
    if (selectedExam) {
      return entriesForContexts(contextsForExam(selectedExam).filter(({ room }) => selectedExportKeys.includes(`room:${room.id}`)), signal);
    }
    return [];
  }

  async function exportEntries(entries?: ExportEntry[] | ((signal: AbortSignal) => AsyncIterable<ExportEntry>)) {
    if (archiveRequest.current) return;
    const controller = new AbortController();
    archiveRequest.current = controller;
    const { signal } = controller;
    setExporting(true);
    setError('');
    let output: TransformStream<Uint8Array, Uint8Array> | undefined;
    let finished = false;
    try {
      const { ZipWriter, TextReader } = await import('@zip.js/zip.js');
      output = new TransformStream<Uint8Array, Uint8Array>();
      const archive = new Response(output.readable, { headers: { 'Content-Type': 'application/zip' } }).blob();
      void archive.catch(() => {}); // A failed source aborts this output below.
      const zip = new ZipWriter(output.writable, { level: 0, useWebWorkers: false });
      const folders = new Set<string>();
      const source = typeof entries === 'function' ? entries(signal) : entries || currentSelectedEntries(signal);
      for await (const { exam, room, candidate, recording } of source) {
        const video = alertVideoSource(recording.evidence, recording.objectPath);
        if (!video) continue;
        const folder = `${safeName(exam.name)}/${safeName(room.name)}/${safeName(candidate.examNumber)}-${safeName(displayCandidate(candidate))}/${safeName(recording.name)}-${safeName(recording.id)}`;
        if (folders.has(folder)) continue;
        folders.add(folder);
        const response = await fetch(video, { signal });
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('异常录像下载失败'); }
        const size = Number(response.headers.get('content-length') ?? NaN);
        const input = { readable: response.body, ...(!response.headers.has('content-encoding') && Number.isSafeInteger(size) && size >= 0 ? { size } : {}) };
        const extension = response.headers.get('content-type')?.includes('mp4') ? '.mp4' : fileExt(video);
        await zip.add(`${folder}/异常录像${extension}`, input, { signal });
        const notes = [`异常时间：${recording.createdAt}`, evidenceStatus(recording.evidence)];
        await zip.add(`${folder}/录像说明.txt`, new TextReader(notes.join('\n')), { signal });
      }
      if (!folders.size) { window.alert('当前选择中没有可导出的视频'); return; }
      await zip.close();
      const blob = await archive;
      finished = true;
      signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `历史录像-${new Date().toISOString().slice(0, 10)}.zip`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : '导出失败');
    } finally {
      if (!finished) {
        controller.abort();
        await output?.writable.abort().catch(() => {});
      }
      if (archiveRequest.current === controller) {
        archiveRequest.current = null;
        setExporting(false);
      }
    }
  }

  async function exportContexts(contexts: CandidateContext[]) {
    await exportEntries(signal => entriesForContexts(contexts, signal));
  }

  async function exportFullRecording(scope: { roomId?: string; candidateId?: string } = {}) {
    if (archiveRequest.current) return;
    const controller = new AbortController();
    archiveRequest.current = controller;
    setExporting(true); setError(''); setMessage('');
    try {
      const url = fullRecordingUrl(examId, scope);
      const { trackCount, format } = await api<{ trackCount: number; format: string }>(`${url}&download=check`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      link.href = `${url}&download=1`;
      link.download = '';
      link.hidden = true;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
      setMessage(`已开始下载 ${trackCount} 路整场录像（${format.toUpperCase()}），请在浏览器下载列表查看进度。`);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '完整录像导出失败');
    } finally {
      if (archiveRequest.current === controller) { archiveRequest.current = null; setExporting(false); }
    }
  }

  async function removeRecordings(input: { examIds: string[] } | { alertIds: string[] }, description: string) {
    if (!window.confirm(`确认永久删除${description}？将清理监考录像及异常截图，保留考试成绩、考生资料和异常日志。共用片段会保留供其他异常查看。文件清理后无法恢复。`)) return;
    setDeleting(true); setError(''); setMessage('');
    try {
      await api('/api/recordings', { method: 'DELETE', body: JSON.stringify(input) });
      setSelectedExportKeys([]); setLoadedVideoIds([]); setRevision(r => r + 1);
      if ('examIds' in input) pushSelection('', '', true);
      await load();
      if ('alertIds' in input && selectedCandidateId) { setRecordingPage(1); await loadCandidateRecordings(selectedCandidateId, { page: 1 }); }
      setMessage('录像记录已删除，文件正在后台清理。');
    } catch (error) { setError(error instanceof Error ? error.message : '删除失败'); }
    finally { setDeleting(false); }
  }
  const selectedDeletionAlerts = selectedCandidate?.recordings.filter(r => selectedExportKeys.includes(`recording:${r.id}`)) || [];

  async function changeRecordingPage(page: number) {
    if (!selectedCandidate || page < 1 || page > Math.ceil(selectedCandidate.recordingCount / RECORDING_PAGE_SIZE)) return;
    setRecordingPage(page);
    setLoadedVideoIds([]);
    try { await loadCandidateRecordings(selectedCandidate.id, { page }); }
    catch (err) { setError(err instanceof Error ? err.message : '录像加载失败'); }
  }

  return (
    <div className="grid">
      <div className="topbar topbar-actions">
        <div className="management-actions">
          {selectedExam && !selectedRoom && selectedExam.hasFullRecordings ? <button className="button secondary" disabled={exporting || deleting} onClick={() => void exportFullRecording()}><Download size={18} />导出本场完整录像</button> : null}
          {selectedExam && !selectedRoom && selectedExam.recordingCount > 0 ? <button className="button secondary" disabled={exporting || deleting} onClick={() => void exportContexts(contextsForExam(selectedExam))}><Download size={18} />导出本场异常录像</button> : null}
          {selectedCandidate && selectedCandidate.hasFullRecordings ? <button className="button secondary" disabled={exporting || deleting} onClick={() => void exportFullRecording({ candidateId: selectedCandidate.id })}><Download size={18} />导出考生完整录像</button> : null}
          {selectedExam?.canDelete && selectedDeletionAlerts.length > 0 && <button className="button secondary" disabled={deleting || exporting} onClick={() => void removeRecordings({ alertIds: selectedDeletionAlerts.map(r => r.id) }, `所选 ${selectedDeletionAlerts.length} 条异常录像`)}>删除所选录像</button>}
          <button className="button" onClick={() => void exportEntries()} disabled={!selectedExportKeys.length || exporting || deleting}>
            <Download size={18} />
            {exporting ? '导出中' : `导出已选${selectedExportKeys.length ? ` ${selectedExportKeys.length}` : ''}`}
          </button>
          <button className="button secondary" onClick={() => void (selectedCandidateId
            ? loadCandidateRecordings(selectedCandidateId, { page: recordingPage }).catch((err) => setError(err instanceof Error ? err.message : '加载失败'))
            : load())}>
            <RefreshCw size={18} />
            刷新
          </button>
        </div>
      </div>
      <p className="muted" style={{ margin: 0 }}>完整录像和异常录像保存 {RECORDING_RETENTION_DAYS} 天，到期自动清理。请在到期前导出需要留存的录像。</p>
      {selectedExam?.fullRecordingNextExpiry ? <div className="muted">本场最早到期的整场录像 · {new Date(selectedExam.fullRecordingNextExpiry).toLocaleString()}</div> : null}
      {selectedExam ? <div className="muted">{selectedExam.recordingCount} 条异常记录 · {selectedExam.fullRecordingCount} 路已归档 · {selectedExam.mediaCount} 个存储片段 · {(selectedExam.bytes / 1024 ** 3).toFixed(2)} GiB</div> : null}
      {message && <div className="card" role="status">{message}</div>}
      <FileCleanupStatus kind="MEDIA" examId={examId} revision={revision} />
      {error ? <div className="card" style={{ color: 'var(--danger)' }}>{error}</div> : null}

      {!selectedExam && !error ? <div className="card muted">{loading ? '正在加载本场考试录像…' : '本场考试暂无历史录像'}</div> : null}

      {selectedExam && !selectedRoom ? (
        <section className="recording-list-grid">
          {selectedExam.canDelete && <div className="card"><button className="button secondary" disabled={deleting || exporting || !selectedExam.hasFullRecordings && !selectedExam.mediaCount && !selectedExam.recordingCount} onClick={() => void removeRecordings({ examIds: [selectedExam.id] }, `“${selectedExam.name}”的全部录像`)}><Trash2 size={16} />删除本场全部录像</button><span className="muted"> 包含 {selectedExam.fullRecordingCount} 路已归档录像和 {selectedExam.mediaCount} 个存储片段</span></div>}
          {selectedExam.rooms.map((room) => (
            <article className="card recording-nav-card" key={room.id}>
              <label className="recording-select">
                <input
                  type="checkbox"
                  checked={selectedExportKeys.includes(`room:${room.id}`)}
                  onChange={(event) => toggleExportKey(`room:${room.id}`, event.target.checked)}
                />
                选择
              </label>
              <button className="recording-card-main" onClick={() => pushSelection(room.id)}>
                <strong>{room.name}</strong>
                <span>{room.candidates.length} 个考号</span>
                <b>{room.recordingCount} 条异常记录 · {room.fullRecordingCount} 路已归档录像{!room.fullRecordingCount && room.hasFullRecordings ? ' · 等待归档' : ''}</b>
              </button>
              <button className="button secondary compact-button" onClick={() => void exportContexts(contextsForRoom(selectedExam, room))} disabled={!room.recordingCount || exporting}>
                导出考室异常录像
              </button>
              {room.hasFullRecordings ? <button className="button secondary compact-button" type="button" onClick={() => void exportFullRecording({ roomId: room.id })} disabled={exporting || deleting}>导出考室完整录像</button> : null}
            </article>
          ))}
          {!selectedExam.rooms.length ? <div className="card muted">该考试暂无录像</div> : null}
        </section>
      ) : null}

      {selectedRoom && !selectedCandidate ? (
        <section className="recording-list-grid">
          {selectedRoom.candidates.map((candidate) => (
            <article className="card recording-nav-card" key={candidate.id}>
              <label className="recording-select">
                <input
                  type="checkbox"
                  checked={selectedExportKeys.includes(`candidate:${candidate.id}`)}
                  onChange={(event) => toggleExportKey(`candidate:${candidate.id}`, event.target.checked)}
                />
                选择
              </label>
              <button className="recording-card-main" onClick={() => pushSelection(selectedRoomId, candidate.id)}>
                <strong>{displayCandidate(candidate)}</strong>
                <span>考号：{candidate.examNumber} / 座位：{candidate.seatNo}</span>
                <b>{candidate.recordingCount} 条异常记录 · {candidate.fullRecordingCount} 路已归档录像{!candidate.fullRecordingCount && candidate.hasFullRecordings ? ' · 等待归档' : ''}</b>
              </button>
              <button
                className="button secondary compact-button"
                onClick={() => selectedExam && selectedRoom && void exportContexts([{ exam: selectedExam, room: selectedRoom, candidate }])}
                disabled={!candidate.recordingCount || exporting}
              >
                导出考生异常录像
              </button>
              {candidate.hasFullRecordings ? <button className="button secondary compact-button" type="button" onClick={() => void exportFullRecording({ candidateId: candidate.id })} disabled={exporting || deleting}>导出考生完整录像</button> : null}
            </article>
          ))}
          {!selectedRoom.candidates.length ? <div className="card muted">该考室暂无异常录像</div> : null}
        </section>
      ) : null}

      {selectedCandidate ? (
        <section className="recording-grid">
          {selectedCandidate.hasFullRecordings ? <FullRecordingTracks key={selectedCandidate.id} examId={examId} candidateId={selectedCandidate.id} /> : null}
          {loadingCandidateId === selectedCandidate.id ? <div className="card muted">正在加载该考生的录像…</div> : null}
          {selectedCandidate.recordings.map((recording) => (
            <article className="card grid" key={recording.id}>
              <div>
                <label className="recording-select">
                  <input
                    type="checkbox"
                    checked={selectedExportKeys.includes(`recording:${recording.id}`)}
                    onChange={(event) => toggleExportKey(`recording:${recording.id}`, event.target.checked)}
                  />
                  选择
                </label>
                <strong>{recording.name}</strong>
                <div className="muted">{new Date(recording.createdAt).toLocaleString()}</div>
                <div className="muted">{recording.acknowledgedAt ? '已处理' : '未处理'}</div>
                <div className="muted">{evidenceStatus(recording.evidence)}</div>
                {alertVideoSource(recording.evidence, recording.objectPath) && <a
                  className="button secondary compact-button recording-single-export"
                  href={recording.evidence?.videoUrl ? recording.evidence.videoUrl + '?download=1' : recording.objectPath!}
                  download>下载录像</a>}
                {selectedExam?.canDelete && <button className="button secondary compact-button" disabled={deleting || exporting} onClick={() => void removeRecordings({ alertIds: [recording.id] }, `“${recording.name}”的录像`)}>删除录像</button>}
              </div>
              <div className="recording-media">
                {alertVideoSource(recording.evidence, recording.objectPath) ? (
                  loadedVideoIds.includes(recording.id) ? (
                    <AlertEvidencePlayer key={recording.id} evidence={recording.evidence} fallback={recording.objectPath} />
                  ) : (
                    <button
                      type="button"
                      className="recording-empty recording-load-button"
                      onClick={() => setLoadedVideoIds((ids) => [...ids, recording.id])}
                    >
                      点击加载录像
                    </button>
                  )
                ) : (
                  <div className="recording-empty">{recording.evidence?.pending ? '正在等待异常录像保存' : '暂无视频'}</div>
                )}
              </div>
            </article>
          ))}
          {!selectedCandidate.recordings.length && loadingCandidateId !== selectedCandidate.id ? <div className="card muted">该考号暂无异常录像</div> : null}
          {selectedCandidate.recordingCount > RECORDING_PAGE_SIZE ? (
            <div className="recording-pagination card">
              <button className="button secondary" onClick={() => void changeRecordingPage(recordingPage - 1)} disabled={recordingPage <= 1 || loadingCandidateId === selectedCandidate.id}>上一页</button>
              <span>第 {recordingPage} / {Math.ceil(selectedCandidate.recordingCount / RECORDING_PAGE_SIZE)} 页</span>
              <button className="button secondary" onClick={() => void changeRecordingPage(recordingPage + 1)} disabled={recordingPage >= Math.ceil(selectedCandidate.recordingCount / RECORDING_PAGE_SIZE) || loadingCandidateId === selectedCandidate.id}>下一页</button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
