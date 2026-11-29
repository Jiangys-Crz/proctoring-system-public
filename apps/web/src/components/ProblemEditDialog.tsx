'use client';

import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ProblemDraft } from '@/lib/problem-authoring';
import { api } from './api';
import { MarkdownComposer } from './MarkdownComposer';
import { ProblemCreateDialog } from './ProblemCreateDialog';
import styles from './ProblemCreateDialog.module.css';

type Authoring = {
  draft: ProblemDraft | null;
  id: string;
  revisionId: string;
  pid: string;
  title: string;
  content: string;
  tags: string[];
  difficulty: number;
};

export function ProblemEditDialog({ problemId, onClose, onSaved }: { problemId: string; onClose: () => void; onSaved: () => void }) {
  const [authoring, setAuthoring] = useState<Authoring | null>(null);
  const [tags, setTags] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const path = `/api/problems/${encodeURIComponent(problemId)}/authoring`;

  useEffect(() => {
    const controller = new AbortController();
    void api<Authoring>(path, { cache: 'no-store', signal: controller.signal }).then(result => {
      setTags(result.tags.join('，'));
      setAuthoring(result);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取编辑内容');
    });
    return () => controller.abort();
  }, [path]);

  async function saveMetadata() {
    if (!authoring || saving) return;
    setSaving(true);
    setError('');
    const { pid, title, content, difficulty, revisionId } = authoring;
    try {
      await api(path, {
        method: 'PATCH',
        body: JSON.stringify({ revisionId, pid, title, content, difficulty, tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) })
      });
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '题目保存失败');
    } finally {
      setSaving(false);
    }
  }

  if (authoring?.draft) {
    return <ProblemCreateDialog open editing={{ ...authoring, draft: authoring.draft }} onClose={onClose} onSaved={onSaved} />;
  }

  return <div className={`modal-backdrop management-dialog ${styles.backdrop}`}>
    <section className={`modal-panel ${styles.dialog}`} role="dialog" aria-modal="true" aria-labelledby="edit-problem-title" onKeyDown={event => {
      if (event.key === 'Escape' && !saving) onClose();
    }}>
      <header className={styles.header}><h2 id="edit-problem-title">编辑题目</h2></header>
      {authoring ? <form onSubmit={event => { event.preventDefault(); void saveMetadata(); }}>
        <fieldset className={styles.form} disabled={saving}>
          <div className={styles.parameters}>
            <label>题号<input value={authoring.pid} maxLength={100} onChange={event => setAuthoring({ ...authoring, pid: event.target.value })} /></label>
            <label>难度<input type="number" min={0} max={10} value={authoring.difficulty} onChange={event => setAuthoring({ ...authoring, difficulty: Number(event.target.value) })} /></label>
          </div>
          <label className={styles.field}>题目名称<input value={authoring.title} required maxLength={200} onChange={event => setAuthoring({ ...authoring, title: event.target.value })} /></label>
          <label className={styles.field}>标签<input value={tags} onChange={event => setTags(event.target.value)} placeholder="用逗号分隔多个标签" /></label>
          <div className={styles.field}>
            <span>题目描述</span>
            <MarkdownComposer rows={15} maxLength={2 * 1024 * 1024} value={authoring.content} onChange={content => setAuthoring({ ...authoring, content })} disabled={saving} />
          </div>
        </fieldset>
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
        <footer className={styles.footer}>
          <button type="button" className="button secondary" disabled={saving} onClick={onClose}>关闭</button>
          <button type="submit" className="button" disabled={saving}>{saving ? '保存中…' : '保存修改'}</button>
        </footer>
      </form> : <>
        {error ? <p className={styles.error} role="alert">{error}</p> : <div className={styles.form} role="status"><LoaderCircle className="spin" size={18} /> 正在读取题目</div>}
        <footer className={styles.footer}><button type="button" className="button secondary" onClick={onClose}>关闭</button></footer>
      </>}
    </section>
  </div>;
}
