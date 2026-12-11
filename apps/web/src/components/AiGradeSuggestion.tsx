'use client';

import { formatScore } from '@cwnupaa/proctor-shared';
import { Check, LoaderCircle, Sparkles, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api';
import styles from './ExamGrading.module.css';

type Suggestion = { score: number; reason: string };
type Result = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; suggestion: Suggestion };

export function AiGradeSuggestion({ examId, submissionId, maximum, disabled, onAdopt }: {
  examId: string; submissionId: string; maximum: number; disabled: boolean; onAdopt: (score: number) => void;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const request = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const open = result !== null;
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, [open]);
  useEffect(() => () => request.current?.abort(), []);

  function close() {
    request.current?.abort();
    request.current = null;
    setResult(null);
  }

  async function suggest() {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult({ state: 'loading' });
    try {
      const suggestion = await api<Suggestion>(`/api/exams/${encodeURIComponent(examId)}/grading/ai`, {
        method: 'POST', body: JSON.stringify({ submissionId }), signal: controller.signal, timeoutMs: 55_000,
      });
      if (!controller.signal.aborted) setResult({ state: 'ready', suggestion });
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message = cause instanceof Error && cause.name !== 'AbortError' ? cause.message : 'AI 评分请求超时，请重试';
        setResult({ state: 'failed', message });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  return <>
    <button type="button" className="ks-grade-reset" disabled={disabled} aria-haspopup="dialog"
      onClick={() => void suggest()}><Sparkles size={15} aria-hidden="true" />AI评分</button>
    {result && createPortal(<dialog ref={dialog} className={`nova-dialog ${styles.suggestion}`} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}>
      <header className="nova-dialog-header">
        <h2 id={titleId}>AI评分</h2>
        <button type="button" className="nova-dialog-close" aria-label="关闭AI评分" onClick={close}><X size={20} /></button>
      </header>
      <div className="nova-dialog-body" aria-live="polite">
        {result.state === 'loading' && <p className={styles.pending} role="status"><LoaderCircle className="spin" size={20} aria-hidden="true" />AI 评分中…</p>}
        {result.state === 'failed' && <p className="nova-dialog-error" role="alert">{result.message}</p>}
        {result.state === 'ready' && <>
          <p className={styles.points}>建议分数 <strong>{formatScore(result.suggestion.score)}</strong> / {formatScore(maximum)}</p>
          <h3 className={styles.reasonTitle}>评分依据</h3>
          <p className={styles.reason}>{result.suggestion.reason}</p>
          <p className={styles.adoptHint}>采用后会填入人工评分框，点击「保存评分」后生效。</p>
        </>}
      </div>
      {result.state !== 'loading' && <footer className="nova-dialog-footer">
        <button type="button" className="button secondary" onClick={() => void suggest()}>{result.state === 'failed' ? '重试' : '重新评分'}</button>
        {result.state === 'ready' && <button type="button" className="button" onClick={() => {
          onAdopt(result.suggestion.score);
          close();
        }}><Check size={16} aria-hidden="true" />采用建议分数</button>}
      </footer>}
    </dialog>, document.body)}
  </>;
}
