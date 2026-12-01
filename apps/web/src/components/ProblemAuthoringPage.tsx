'use client';

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import styles from './ProblemCreateDialog.module.css';

type AuthoringStep = { title: string; children: ReactNode; onClose: () => void; onSave: () => void };

export function ProblemAuthoringPage({ title, backLabel, closingDisabled, onClose, onSave, step, sections, children }: {
  title: string; backLabel: string; closingDisabled?: boolean; onClose: () => void; onSave?: () => void;
  step?: AuthoringStep; sections?: boolean; children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);

  function shortcuts(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
    if (step && event.key === 'Escape') {
      event.preventDefault();
      if (!event.repeat) step.onClose();
    } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!event.repeat) (step?.onSave ?? onSave)?.();
    }
  }

  return <section className={`management-page ${styles.workspace}`} aria-labelledby="authoring-title" onKeyDown={shortcuts}>
    <header className={styles.header}>
      <button type="button" className={styles.back} onClick={step?.onClose ?? onClose} disabled={closingDisabled}>
        <ArrowLeft size={17} aria-hidden="true" />{step ? '返回题目编辑' : backLabel}
      </button>
      <h1 ref={heading} tabIndex={-1} id="authoring-title">{step?.title ?? title}</h1>
      {sections && !step && <nav className={styles.sectionNav} aria-label="题目编辑分区">
        {([['problem-content', '题目内容'], ['problem-judge', '测评设置'], ['problem-files', '文件管理']] as const).map(([id, label]) =>
          <button key={id} type="button" onClick={() => {
            const section = document.getElementById(id);
            section?.focus({ preventScroll: true });
            section?.scrollIntoView({ block: 'start' });
          }}>{label}</button>)}
      </nav>}
    </header>
    <div className={styles.viewport} hidden={Boolean(step)}>
      <div className={styles.paper}>{children}</div>
    </div>
    {step && <div className={styles.viewport}><div className={styles.paper}>{step.children}</div></div>}
  </section>;
}
