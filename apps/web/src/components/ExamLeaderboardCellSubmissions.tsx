'use client';

import { formatContestDateTime, formatScore } from '@cwnupaa/proctor-shared';
import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from './api';
import { ExamSubmissionDetail, ExamSubmissionDialog } from './ExamSubmissionDetail';
import { resultText, resultTone, type Cursor, type Page, type Submission } from './exam-submission-list';
import styles from './ExamSubmissionDetail.module.css';

type Props = {
  examId: string; candidateId: string; scope: 'personal' | 'team'; displayName: string;
  problemId: string; problemTitle: string; timePoint?: number | null; onClose: () => void;
};

export function ExamLeaderboardCellSubmissions({ examId, candidateId, scope, displayName, problemId, problemTitle, timePoint, onClose }: Props) {
  const [cursors, setCursors] = useState<(Cursor | null)[]>([null]);
  const [selected, setSelected] = useState<Submission | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ url: string; page?: Page; error?: string }>();
  const base = '/api/exams/' + encodeURIComponent(examId) + '/submissions';
  const params = new URLSearchParams({ view: 'page', candidateId, scope, problemId, ...cursors.at(-1) });
  if (timePoint != null) params.set('timePoint', String(timePoint));
  const url = base + '?' + params.toString();
  const page = snapshot?.url === url ? snapshot.page : undefined;
  const error = snapshot?.url === url ? snapshot.error : undefined;
  useEffect(() => {
    const controller = new AbortController();
    api<Page>(url, { signal: controller.signal }).then(page => {
      if (!controller.signal.aborted) setSnapshot({ url, page });
    }).catch(cause => {
      if (!controller.signal.aborted) setSnapshot({ url, error: cause instanceof Error ? cause.message : '读取提交记录失败' });
    });
    return () => controller.abort();
  }, [url, attempt]);

  return <>
    <ExamSubmissionDialog label="题目提交记录" title={displayName + ' · ' + problemTitle} backLabel="返回排行榜" onClose={onClose}>
      {timePoint != null && <p className={styles.cutoff}>截至 {formatContestDateTime(new Date(timePoint).toISOString())}</p>}
      {error ? <div role="alert" className={styles.feedback}>{error}
        <button type="button" className={styles.back} onClick={() => { setSnapshot(undefined); setAttempt(value => value + 1); }}>重新加载</button>
      </div> : !page ? <div role="status" className={styles.feedback}><LoaderCircle size={17} className="spin" />正在加载提交记录…</div>
        : !page.rows.length ? <p className={styles.feedback}>暂无提交记录</p>
          : <div className="exam-overview-table-wrap"><table className="exam-overview-table">
            <thead><tr><th>提交时间</th><th>考生</th><th>语言</th><th>结果</th><th>得分</th><th>测试点</th><th>提交内容</th></tr></thead>
            <tbody>{page.rows.map(row => <tr key={row.id}>
              <td><time dateTime={row.createdAt}>{formatContestDateTime(row.createdAt)}</time></td>
              <td><strong>{row.candidate.name || row.candidate.examNumber}</strong><small>{row.candidate.studentId || row.candidate.examNumber}</small></td>
              <td>{row.lang}</td><td><span className={'submission-result-tag ' + resultTone(row.status)}>{resultText(row)}</span></td>
              <td>{formatScore(row.score)}</td><td>{row.passedTestCases} / {row.totalTestCases}</td>
              <td><button type="button" className={styles.back} aria-haspopup="dialog" onClick={() => setSelected(row)}>查看提交内容</button></td>
            </tr>)}</tbody>
          </table></div>}
      {(cursors.length > 1 || page?.next) && <nav aria-label="题目提交记录翻页" className={styles.pagination}>
        <button type="button" className={styles.back} disabled={cursors.length === 1} onClick={() => setCursors(prev => prev.slice(0, -1))}>上一页</button>
        <span>第 {cursors.length} 页</span>
        <button type="button" className={styles.back} disabled={!page?.next} onClick={() => {
          if (page?.next) setCursors(prev => [...prev, page.next]);
        }}>下一页</button>
      </nav>}
    </ExamSubmissionDialog>
    {selected && <ExamSubmissionDetail key={selected.id} url={base + '/' + encodeURIComponent(selected.id)} submission={selected}
      result={resultText(selected)} onClose={() => setSelected(null)} />}
  </>;
}
