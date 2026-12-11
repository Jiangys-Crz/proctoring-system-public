'use client';

import { formatContestDateTime, formatScore } from '@cwnupaa/proctor-shared';
import { ArrowLeft, LoaderCircle } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { problemLabel } from '@/lib/contest-rules';
import { api } from './api';
import { CodePreview, CopyTextButton } from './CodeHighlight';
import type { Submission } from './exam-submission-list';
import styles from './ExamSubmissionDetail.module.css';

const SubmittedSource = memo(function SubmittedSource({ code, lang }: { code: string; lang: string }) {
  // Avoid generating a DOM node for every token or line of large submissions.
  if (code.length > 64 * 1024) return <pre className={styles.plainSource}><code>{code}</code></pre>;
  return <CodePreview code={code} language={lang} showLineNumbers className={styles.source} />;
});

export function ExamSubmissionDialog({ label, title, backLabel, onClose, children }: {
  label: string; title: string; backLabel: string; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className={styles.dialog} ref={dialog} aria-label={label} onCancel={event => {
    event.preventDefault();
    onClose();
  }}>
    <header className={styles.header}>
      <button type="button" className={styles.back} onClick={onClose}><ArrowLeft size={17} />{backLabel}</button>
      <h2>{title}</h2>
    </header>
    <div className={styles.body}>{children}</div>
  </dialog>;
}

export function ExamSubmissionDetail({ url, submission, result, onClose }: {
  url: string; submission: Submission; result: string; onClose: () => void;
}) {
  const [code, setCode] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setCode(undefined);
    setError('');
    api<{ code: string }>(url, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setCode(value.code);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '读取提交内容失败');
    });
    return () => controller.abort();
  }, [url, attempt]);

  const { candidate, problem } = submission;
  return <ExamSubmissionDialog label="提交详情" title={(problem.label || problemLabel(problem.order)) + ' · ' + problem.title}
    backLabel="返回提交列表" onClose={onClose}>
      <dl className={styles.metadata}>
        <div><dt>考生</dt><dd>{candidate.name || candidate.examNumber}</dd></div>
        {candidate.studentId && <div><dt>学号</dt><dd>{candidate.studentId}</dd></div>}
        {candidate.teamName && <div><dt>队伍</dt><dd>{candidate.teamName}</dd></div>}
        <div><dt>考号</dt><dd>{candidate.examNumber}</dd></div>
        <div><dt>提交时间</dt><dd><time dateTime={submission.createdAt}>{formatContestDateTime(submission.createdAt)}</time></dd></div>
        <div><dt>结果</dt><dd>{result}</dd></div>
        <div><dt>得分</dt><dd>{formatScore(submission.score)}</dd></div>
        <div><dt>测试点</dt><dd>{submission.passedTestCases} / {submission.totalTestCases}</dd></div>
      </dl>
      <div className={styles.sourceHeading}>
        <h3>提交内容</h3><span>{submission.lang === '_' ? '提交答案' : submission.lang}</span>
        {code && <CopyTextButton text={code} label="复制提交内容" className={styles.back} />}
      </div>
      {error ? <div className={styles.feedback} role="alert">{error}
        <button type="button" className={styles.back} onClick={() => setAttempt(value => value + 1)}>重新加载</button>
      </div> : code === undefined ? <div className={styles.feedback} role="status"><LoaderCircle size={17} className="spin" />正在加载提交内容…</div>
        : code === '' ? <p className={styles.feedback}>此提交没有文本内容。</p>
          : <SubmittedSource code={code} lang={submission.lang} />}
  </ExamSubmissionDialog>;
}
