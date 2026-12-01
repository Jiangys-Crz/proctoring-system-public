'use client';

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { AUTHORING_LIMITS } from '@/lib/problem-authoring';
import type { AuthoringFileChanges, ManualTestCase } from './ProblemAuthoringFiles';
import styles from './ProblemCreateDialog.module.css';

export function useManualProblemCase(setFiles: Dispatch<SetStateAction<AuthoringFileChanges>>) {
  const [draft, setDraft] = useState<ManualTestCase | null>(null);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLElement>(null);
  const active = draft !== null;

  useEffect(() => {
    if (!active) return;
    const previous = opener.current;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active]);

  function open() {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError('');
    setDraft({ input: '', output: '' });
  }

  function close() {
    if (draft && (draft.input || draft.output) && !window.confirm('本次输入尚未添加，确定取消？')) return;
    setDraft(null);
  }

  function add() {
    if (!draft) return;
    const encoder = new TextEncoder();
    if (encoder.encode(draft.input).length > AUTHORING_LIMITS.testText || encoder.encode(draft.output).length > AUTHORING_LIMITS.testText) {
      setError('输入数据和输出数据各不能超过 1 MiB。');
      return;
    }
    setFiles(current => ({ ...current, manualCases: [...current.manualCases, draft] }));
    setDraft(null);
  }

  return {
    open,
    step: draft ? {
      title: '添加测试数据',
      onClose: close,
      onSave: add,
      children: <section className={styles.testEditor} aria-labelledby="authoring-title">
          <label className={styles.field}>输入数据<textarea ref={input} rows={7} value={draft.input} maxLength={AUTHORING_LIMITS.testText}
            spellCheck={false} onChange={event => { setDraft({ ...draft, input: event.target.value }); setError(''); }} /></label>
          <label className={styles.field}>输出数据<textarea rows={7} value={draft.output} maxLength={AUTHORING_LIMITS.testText}
            spellCheck={false} onChange={event => { setDraft({ ...draft, output: event.target.value }); setError(''); }} /></label>
          {error ? <p className={styles.fieldError} role="alert">{error}</p> : null}
          <div className={styles.actions}>
            <button type="button" className="button secondary" onClick={close}>取消</button>
            <button type="button" className="button" onClick={add} aria-keyshortcuts="Control+S Meta+S">添加</button>
          </div>
        </section>,
    } : undefined,
  };
}
