'use client';

import { formatScore } from '@cwnupaa/proctor-shared';
import { useEffect, useRef, useState } from 'react';
import { Ban, Flag, LoaderCircle, RotateCcw } from 'lucide-react';
import { api } from './api';
import { startVisiblePolling } from './monitor-polling';
import { problemLabel } from '@/lib/contest-rules';

type Submission = {
  id: string; lang: string; status: number; statusText: string | null; score: number;
  passedTestCases: number; totalTestCases: number; time: number; memory: number; createdAt: string;
  candidate: { examNumber: string; name: string | null; teamName: string | null };
  problem: { order: number; label?: string | null; title: string; sourceDeleted?: boolean };
};

type Cursor = { before: string; beforeId: string };
type Page = { rows: Submission[]; next: Cursor | null };

function dateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const datePart = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  const timePart = [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':');
  return `${datePart} ${timePart}`;
}

function resultText(submission: Submission) {
  if ([0, 20, 21, 22].includes(submission.status)) return submission.statusText || '等待评测';
  return submission.statusText || (submission.status === 1 ? '答案正确' : `状态 ${submission.status}`);
}

function resultTone(status: number) {
  if ([0, 20, 21, 22].includes(status)) return 'pending';
  if ([1, 32].includes(status)) return 'accepted';
  if ([9, 30, 31].includes(status)) return 'ignored';
  return 'failed';
}

function SubmissionCode({ url }: { url: string }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || code !== undefined) return;
    const controller = new AbortController();
    setError('');
    api<{ code: string }>(url, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setCode(value.code);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message || '读取提交内容失败'); });
    return () => controller.abort();
  }, [url, open, code]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看提交内容</summary>
    {open && (error ? <span role="alert">{error}</span> : code === undefined ? <span>正在加载…</span> : <pre><code>{code}</code></pre>)}
  </details>;
}

export function ExamSubmissionsPanel({ examId, total }: { examId: string; total: number }) {
  const base = '/api/exams/' + encodeURIComponent(examId) + '/submissions';
  const [cursors, setCursors] = useState<(Cursor | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  const query = cursor ? '&' + new URLSearchParams(cursor).toString() : '';
  const url = base + '?view=page' + query;
  const [result, setResult] = useState<{ url: string; page: Page }>();
  const page = result?.url === url ? result.page : undefined;
  const submissions = page?.rows ?? [];
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [submissionAction, setSubmissionAction] = useState<{ id: string; action: 'rejudge' | 'ignore' } | null>(null);
  const [bulkRejudging, setBulkRejudging] = useState(false);
  const [bulkRejudgeMessage, setBulkRejudgeMessage] = useState('');
  const poller = useRef<ReturnType<typeof startVisiblePolling> | null>(null);
  useEffect(() => {
    setReadError('');
    const task = startVisiblePolling(async signal => {
      try {
        const snapshot = await api<Page>(url, { signal });
        if (!signal.aborted) { setResult({ url, page: snapshot }); setReadError(''); }
      } catch (err) {
        if (!signal.aborted) setReadError(err instanceof Error ? err.message : '递交记录加载失败');
      }
    }, 2000);
    poller.current = task;
    return () => { task.stop(); poller.current = null; };
  }, [url]);
  async function actOnSubmission(submission: Submission, action: 'rejudge' | 'ignore') {
    if (submissionAction || bulkRejudging) return;
    if (action === 'ignore' && !window.confirm('确认取消这条递交的成绩？该记录会保留，但不再计入排行榜。')) return;
    setSubmissionAction({ id: submission.id, action });
    setError('');
    try {
      await api(`/api/exams/${examId}/submissions/${encodeURIComponent(submission.id)}`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      await poller.current?.refresh();
    } catch {
      setError(action === 'rejudge' ? '重测失败，请检查判题机节点后重试' : '取消成绩失败，请稍后重试');
    } finally {
      setSubmissionAction(null);
    }
  }

  async function rejudgeAllSubmissions() {
    if (bulkRejudging || submissionAction) return;
    if (!window.confirm('确认重测本场考试的所有有效递交？已取消成绩的记录会被跳过，人工评分不会被修改。')) return;
    setBulkRejudging(true);
    setBulkRejudgeMessage('');
    setError('');
    try {
      const result = await api<{ total: number; completed: number; failed: number; queued?: number }>(`/api/exams/${examId}/submissions`, { method: 'POST' });
      setBulkRejudgeMessage(result.queued !== undefined ? `已将 ${result.queued} 条递交加入后台重测队列，人工评分未改变` : result.failed ? `已重测 ${result.completed}/${result.total} 条，${result.failed} 条失败` : `已完成 ${result.completed} 条递交的重测，人工评分未改变`);
      await poller.current?.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重测所有提交失败');
    } finally {
      setBulkRejudging(false);
    }
  }

  return <section className="exam-overview-card">
      <div className="exam-card-heading"><Flag size={19} /><h2>所有提交</h2><div className="exam-card-heading-actions">{bulkRejudgeMessage ? <span>{bulkRejudgeMessage}</span> : null}<button type="button" onClick={() => void rejudgeAllSubmissions()} disabled={bulkRejudging || Boolean(submissionAction) || !submissions.length}>{bulkRejudging ? <LoaderCircle className="spin" size={15} /> : <RotateCcw size={15} />}{bulkRejudging ? '重测中…' : '重测所有提交'}</button><span>{total} 条记录</span></div></div>
      {(error || readError) && <div className="exam-editor-error" role="alert">{error || readError}</div>}
      {(!page && !readError) ? <div className="exam-overview-empty"><LoaderCircle className="spin" size={18} /> 正在加载递交记录…</div> : <div className="exam-overview-table-wrap"><table className="exam-overview-table exam-submissions-table"><thead><tr><th>操作</th><th>提交时间</th><th>考生 / 队伍</th><th>题目</th><th>语言</th><th>结果</th><th>得分</th><th>测试点</th><th>提交内容</th></tr></thead><tbody>{submissions.map(submission => {
        const rejudging = submissionAction?.id === submission.id && submissionAction.action === 'rejudge';
        const ignoring = submissionAction?.id === submission.id && submissionAction.action === 'ignore';
        return <tr key={submission.id}><td><div className="submission-admin-actions"><button type="button" onClick={() => void actOnSubmission(submission, 'rejudge')} disabled={bulkRejudging || Boolean(submissionAction) || submission.problem.sourceDeleted}>{rejudging ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />}{rejudging ? '重测中…' : '重测'}</button><button className="danger" type="button" onClick={() => void actOnSubmission(submission, 'ignore')} disabled={bulkRejudging || Boolean(submissionAction) || submission.status === 30}>{ignoring ? <LoaderCircle className="spin" size={14} /> : <Ban size={14} />}{ignoring ? '取消中…' : '取消成绩'}</button></div></td><td><time dateTime={submission.createdAt}>{dateTime(submission.createdAt)}</time></td><td><strong>{submission.candidate.teamName || submission.candidate.name || submission.candidate.examNumber}</strong><small>{submission.candidate.examNumber}</small></td><td>{(submission.problem.label || problemLabel(submission.problem.order))} · {submission.problem.title}</td><td>{submission.lang}</td><td><span className={`submission-result-tag ${resultTone(submission.status)}`}>{resultText(submission)}</span></td><td><strong>{formatScore(submission.score)}</strong></td><td>{submission.passedTestCases} / {submission.totalTestCases}</td><td><SubmissionCode url={base + '/' + encodeURIComponent(submission.id)} /></td></tr>;
      })}</tbody></table>{page && !submissions.length ? <div className="exam-overview-empty">暂无递交记录</div> : null}</div>}
      {(cursors.length > 1 || page?.next) && <nav className="exam-card-heading-actions" aria-label="提交记录翻页">
        <button type="button" disabled={cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页</button>
        <span>第 {cursors.length} 页</span>
        <button type="button" disabled={!page?.next} onClick={() => { if (page?.next) setCursors(previous => [...previous, page.next]); }}>下一页</button>
      </nav>}
    </section>;
}
