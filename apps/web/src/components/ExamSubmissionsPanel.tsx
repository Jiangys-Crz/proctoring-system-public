'use client';

import { formatContestDateTime as dateTime, formatScore } from '@cwnupaa/proctor-shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Ban, Flag, LoaderCircle, RotateCcw, Search } from 'lucide-react';
import { api } from './api';
import { ExamSubmissionDetail } from './ExamSubmissionDetail';
import styles from './ExamSubmissionsPanel.module.css';
import { startVisiblePolling } from './monitor-polling';
import { problemLabel } from '@/lib/contest-rules';
import { submissionVerdictOptions } from '@/lib/submission-verdicts';

import { resultText, resultTone, type Submission, type Cursor, type Page } from './exam-submission-list';

type ProblemOption = { id: string; order: number; label?: string | null; title: string };

export function ExamSubmissionsPanel({ examId, total, problems }: { examId: string; total: number; problems: ProblemOption[] }) {
  const base = '/api/exams/' + encodeURIComponent(examId) + '/submissions';
  const [draft, setDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [composing, setComposing] = useState(false);
  const [problemId, setProblemId] = useState('');
  const [status, setStatus] = useState('');
  const [cursors, setCursors] = useState<(Cursor | null)[]>([null]);
  const [selected, setSelected] = useState<Submission | null>(null);
  const closeDetail = useCallback(() => setSelected(null), []);
  const detailOpen = selected !== null;

  useEffect(() => {
    const next = draft.trim();
    if (composing || next === keyword) return;
    const timer = setTimeout(() => {
      setKeyword(next);
      setCursors([null]);
    }, 250);
    return () => clearTimeout(timer);
  }, [draft, keyword, composing]);

  const cursor = cursors[cursors.length - 1];
  const params = new URLSearchParams({ view: 'page', ...cursor });
  if (keyword) params.set('q', keyword);
  if (problemId) params.set('problemId', problemId);
  if (status) params.set('status', status);
  const url = base + '?' + params.toString();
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
    if (detailOpen) return;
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
  }, [url, detailOpen]);

  function resetFilteredPage() {
    if (!composing) setKeyword(draft.trim());
    setCursors([null]);
  }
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
      <div className="exam-card-heading"><Flag size={19} /><h2>所有提交</h2><div className="exam-card-heading-actions">{bulkRejudgeMessage ? <span>{bulkRejudgeMessage}</span> : null}<button type="button" onClick={() => void rejudgeAllSubmissions()} disabled={bulkRejudging || Boolean(submissionAction) || (!total && !submissions.length)}>{bulkRejudging ? <LoaderCircle className="spin" size={15} /> : <RotateCcw size={15} />}{bulkRejudging ? '重测中…' : '重测所有提交'}</button><span>全场 {total} 条记录</span></div></div>
      <div className={`management-toolbar ${styles.filters}`} role="search" aria-label="筛选提交记录">
        <div className="management-search">
          <Search size={17} aria-hidden="true" />
          <input type="search" value={draft} maxLength={200} placeholder="搜索姓名或学号" aria-label="搜索姓名或学号"
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onChange={event => setDraft(event.target.value)} />
        </div>
        <div className="exam-list-filters">
          <select aria-label="筛选题目" value={problemId} onChange={event => {
            setProblemId(event.target.value);
            resetFilteredPage();
          }}>
            <option value="">全部题目</option>
            {problems.map(problem => <option key={problem.id} value={problem.id}>
              {problem.label || problemLabel(problem.order)} · {problem.title}
            </option>)}
          </select>
        </div>
        <div className="exam-list-filters">
          <select aria-label="筛选判题结果" value={status} onChange={event => {
            setStatus(event.target.value);
            resetFilteredPage();
          }}>
            <option value="">全部判题结果</option>
            {submissionVerdictOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        {(draft || problemId || status) && <button type="button" className="button secondary" onClick={() => {
          setDraft(''); setKeyword(''); setProblemId(''); setStatus(''); setCursors([null]);
        }}>清除筛选</button>}
      </div>
      {(error || readError) && <div className="exam-editor-error" role="alert">{error || readError}</div>}
      {(!page && !readError) ? <div className="exam-overview-empty"><LoaderCircle className="spin" size={18} /> 正在加载递交记录…</div> : <div className="exam-overview-table-wrap"><table className="exam-overview-table exam-submissions-table"><thead><tr><th>操作</th><th>提交时间</th><th>考生 / 队伍</th><th>题目</th><th>语言</th><th>结果</th><th>得分</th><th>测试点</th><th>提交内容</th></tr></thead><tbody>{submissions.map(submission => {
        const rejudging = submissionAction?.id === submission.id && submissionAction.action === 'rejudge';
        const ignoring = submissionAction?.id === submission.id && submissionAction.action === 'ignore';
        const { candidate, problem } = submission;
        return <tr key={submission.id}>
          <td><div className="submission-admin-actions">
            <button type="button" onClick={() => void actOnSubmission(submission, 'rejudge')}
              disabled={bulkRejudging || Boolean(submissionAction) || problem.sourceDeleted}>
              {rejudging ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />}{rejudging ? '重测中…' : '重测'}
            </button>
            <button className="danger" type="button" onClick={() => void actOnSubmission(submission, 'ignore')}
              disabled={bulkRejudging || Boolean(submissionAction) || submission.status === 30}>
              {ignoring ? <LoaderCircle className="spin" size={14} /> : <Ban size={14} />}{ignoring ? '取消中…' : '取消成绩'}
            </button>
          </div></td>
          <td><time dateTime={submission.createdAt}>{dateTime(submission.createdAt)}</time></td>
          <td>
            <strong>{candidate.teamName || candidate.name || candidate.examNumber}</strong>
            {candidate.teamName && candidate.name && <small>{candidate.name}</small>}
            <small>{candidate.studentId && `学号 ${candidate.studentId} · `}考号 {candidate.examNumber}</small>
          </td>
          <td>{problem.label || problemLabel(problem.order)} · {problem.title}</td>
          <td>{submission.lang}</td>
          <td><span className={`submission-result-tag ${resultTone(submission.status)}`}>{resultText(submission)}</span></td>
          <td><strong>{formatScore(submission.score)}</strong></td>
          <td>{submission.passedTestCases} / {submission.totalTestCases}</td>
          <td><button type="button" className={styles.view} aria-haspopup="dialog" onClick={() => setSelected(submission)}>查看提交内容</button></td>
        </tr>;
      })}</tbody></table>{page && !submissions.length ? <div className="exam-overview-empty">{keyword || problemId || status ? '没有符合筛选条件的提交' : '暂无递交记录'}</div> : null}</div>}
      {(cursors.length > 1 || page?.next) && <nav className="exam-card-heading-actions" aria-label="提交记录翻页">
        <button type="button" disabled={cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页</button>
        <span>第 {cursors.length} 页</span>
        <button type="button" disabled={!page?.next} onClick={() => { if (page?.next) setCursors(previous => [...previous, page.next]); }}>下一页</button>
      </nav>}
      {selected && <ExamSubmissionDetail key={selected.id} url={base + '/' + encodeURIComponent(selected.id)}
        submission={selected} result={resultText(selected)} onClose={closeDetail} />}
    </section>;
}
