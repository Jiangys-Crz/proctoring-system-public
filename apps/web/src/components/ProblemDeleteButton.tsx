'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, Trash2 } from 'lucide-react';
import { api } from './api';

export function ProblemDeleteButton({ problemId, title, disabled, onDeleted }: {
  problemId: string; title: string; disabled?: boolean; onDeleted: () => void;
}) {
  const [step, setStep] = useState<'confirm' | 'warning' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const headingId = useId();
  const descriptionId = useId();
  const open = step !== null;

  useEffect(() => {
    if (!open) return;
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, [open]);
  useEffect(() => {
    if (step) cancelButton.current?.focus();
  }, [step]);

  function cancel() {
    if (pending.current) return;
    setStep(null);
    setError('');
    requestAnimationFrame(() => trigger.current?.focus());
  }

  async function remove() {
    if (step !== 'warning' || pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ id: string; deleted: true }>(`/api/problems/${encodeURIComponent(problemId)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmProblemId: problemId }),
        timeoutMs: 120_000,
      });
      if (!result?.deleted || result.id !== problemId) throw new Error('无法确认题目已删除，请刷新题库查看');
      setStep(null);
      onDeleted();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除题目失败');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <>
    <button ref={trigger} type="button" className="button danger" disabled={disabled || busy} aria-haspopup="dialog" onClick={() => setStep('confirm')}>
      <Trash2 size={16} aria-hidden="true" />删除题目
    </button>
    {open ? createPortal(<dialog ref={dialog} className="nova-dialog" aria-labelledby={headingId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); cancel(); }}>
      <header className="nova-dialog-header"><h2 id={headingId}>{step === 'confirm' ? '确定删除题目？' : '永久删除题目'}</h2></header>
      <div className="nova-dialog-body">
        <p id={descriptionId}>{step === 'confirm' ? `即将删除题目「${title}」。`
          : `「${title}」的题库题面、附件、测试数据和试做提交将被永久删除。已有考试将保留自己的题目快照、文件和提交记录。`}</p>
        {error ? <p className="nova-dialog-error" role="alert">{error}</p> : null}
      </div>
      <footer className="nova-dialog-footer" key={step}>
        <button ref={cancelButton} type="button" className="button secondary" disabled={busy} onClick={cancel}>取消</button>
        {step === 'confirm' ? <button type="button" className="button" onClick={() => setStep('warning')}>确定</button>
          : <button type="button" className="button danger" disabled={busy} onClick={() => void remove()}>
            {busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Trash2 size={16} aria-hidden="true" />}
            {busy ? '正在删除…' : '永久删除'}
          </button>}
      </footer>
    </dialog>, document.body) : null}
  </>;
}
