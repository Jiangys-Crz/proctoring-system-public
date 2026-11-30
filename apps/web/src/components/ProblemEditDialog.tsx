'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ProblemDraft } from '@/lib/problem-authoring';
import { parseProblemAuthoringContent } from '@/lib/problem-authoring-content';
import { api } from './api';
import { HydroProblemStatement } from './HydroProblemStatement';
import { MarkdownComposer } from './MarkdownComposer';
import { ProblemAuthoringFiles, authoringRequest, emptyAuthoringFileChanges, hasAuthoringFileChanges, hasTestdataZip, type AuthoringFile } from './ProblemAuthoringFiles';
import { ProblemJudgeSettings, judgeYamlIssue } from './ProblemJudgeSettings';
import { ProblemAuthoringWindow, ProblemCreateDialog } from './ProblemCreateDialog';
import { ProblemDeleteButton } from './ProblemDeleteButton';
import { useProblemAuthoringImages } from './useProblemAuthoringImages';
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
  configYaml: string;
  files: AuthoringFile[];
};

export function ProblemEditDialog({ problemId, onClose, onSaved, onDeleted }: {
  problemId: string; onClose: () => void; onSaved: () => void; onDeleted?: () => void;
}) {
  const [authoring, setAuthoring] = useState<Authoring | null>(null);
  const [tags, setTags] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [fullScreen, setFullScreen] = useState(true);
  const [baseline, setBaseline] = useState<Authoring | null>(null);
  const [activeLanguage, setActiveLanguage] = useState<string | null>(null);
  const [statementEdits, setStatementEdits] = useState(() => new Map<string | null, string>());
  const [configYaml, setConfigYaml] = useState<string>();
  const [fileChanges, setFileChanges] = useState(emptyAuthoringFileChanges);
  const form = useRef<HTMLFormElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const savingRef = useRef(false);
  const images = useProblemAuthoringImages();
  const path = `/api/problems/${encodeURIComponent(problemId)}/authoring`;
  const windowMode = { fullScreen, onFullScreenChange: setFullScreen };
  const rawStatement = authoring && !authoring.draft ? authoring.content : '';
  const statement = useMemo(() => parseProblemAuthoringContent(rawStatement, activeLanguage), [rawStatement, activeLanguage]);
  const statementText = statementEdits.get(statement.language) ?? statement.text;
  const dirty = !!authoring && !!baseline && !authoring.draft && (
    authoring.pid !== baseline.pid || authoring.title !== baseline.title || statementEdits.size > 0
    || authoring.difficulty !== baseline.difficulty || tags !== baseline.tags.join('，')
    || configYaml !== undefined || hasAuthoringFileChanges(fileChanges)
  );
  function close() {
    if (savingRef.current || (dirty && !window.confirm('题目修改尚未保存，确定关闭？'))) return;
    onClose();
  }

  function editStatement(text: string) {
    setStatementEdits(current => {
      if (text === (current.get(statement.language) ?? statement.text)) return current;
      const next = new Map(current);
      if (text === statement.text) next.delete(statement.language);
      else next.set(statement.language, text);
      return next;
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    void api<Authoring>(path, { cache: 'no-store', signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setBaseline(result);
      setTags(result.tags.join('，'));
      setActiveLanguage(null);
      setStatementEdits(new Map());
      setConfigYaml(undefined);
      setFileChanges(emptyAuthoringFileChanges);
      setAuthoring(result);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取编辑内容');
    });
    return () => controller.abort();
  }, [path]);

  useEffect(() => {
    if (!dirty) return;
    const leave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', leave);
    return () => window.removeEventListener('beforeunload', leave);
  }, [dirty]);
  useEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  async function saveMetadata() {
    if (!authoring || savingRef.current) return;
    const configError = configYaml === undefined || hasTestdataZip(fileChanges) ? '' : judgeYamlIssue(configYaml);
    if (configError) { setError(configError); return; }
    savingRef.current = true;
    setSaving(true);
    setError('');
    const { pid, title, difficulty, revisionId } = authoring;
    try {
      let content: string | undefined;
      if (statementEdits.size) {
        content = rawStatement;
        for (const [language, text] of statementEdits) {
          content = parseProblemAuthoringContent(content, language).serialize(text);
        }
      }
      const attachedImages = content === undefined ? undefined : await images.serialize([...statementEdits.values()].join('\n'));
      await api(path, {
        method: 'PATCH',
        body: authoringRequest({ revisionId, pid, title: title === baseline?.title ? undefined : title, content, difficulty,
          tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean), images: attachedImages }, fileChanges, configYaml)
      });
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '题目保存失败');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (authoring?.draft) {
    return <ProblemCreateDialog open editing={{ ...authoring, draft: authoring.draft }} onClose={onClose} onSaved={onSaved} onDeleted={onDeleted} windowMode={windowMode} />;
  }

  return <ProblemAuthoringWindow open title="编辑题目" {...windowMode} closingDisabled={saving} onClose={close}
    onSave={authoring ? () => { if (!savingRef.current) form.current?.requestSubmit(); } : undefined}>
      {authoring ? <form ref={form} onSubmit={event => { event.preventDefault(); void saveMetadata(); }}>
        <fieldset className={styles.form} disabled={saving}>
          <div className={styles.parameters}>
            <label>题号<input value={authoring.pid} maxLength={100} onChange={event => setAuthoring({ ...authoring, pid: event.target.value })} /></label>
            <label>难度<input type="number" min={0} max={10} value={authoring.difficulty} onChange={event => setAuthoring({ ...authoring, difficulty: Number(event.target.value) })} /></label>
          </div>
          <label className={styles.field}>题目名称<input value={authoring.title} required maxLength={200} onChange={event => setAuthoring({ ...authoring, title: event.target.value })} /></label>
          <label className={styles.field}>标签<input value={tags} onChange={event => setTags(event.target.value)} placeholder="用逗号分隔多个标签" /></label>
          <div className={`${styles.field} ${styles.primaryStatement}`}>
            <div className={styles.statementHeader}>
              <span>题目描述</span>
              {statement.languages.length > 1 ? <label>题面语言
                <select value={statement.language ?? ''} onChange={event => setActiveLanguage(event.target.value)}>
                  {statement.languages.map(language => <option key={language} value={language}>{language}</option>)}
                </select>
              </label> : null}
            </div>
            <MarkdownComposer key={statement.language ?? 'plain'} problemAuthoring problemId={authoring.id}
              imageUrls={images.previewUrls} onUploadImage={images.uploadImage} rows={15} maxLength={2 * 1024 * 1024}
              value={statementText} onChange={editStatement} disabled={saving}
              renderPreview={content => <HydroProblemStatement content={content} html={false} contentIsLocalized
                problemId={authoring.id} imageUrls={images.previewUrls} />} />
          </div>
          <ProblemJudgeSettings configYaml={configYaml ?? authoring.configYaml} files={authoring.files} fileChanges={fileChanges}
            onChange={value => setConfigYaml(value === authoring.configYaml ? undefined : value)} disabled={saving} />
          <ProblemAuthoringFiles files={authoring.files} changes={fileChanges} configYaml={configYaml ?? authoring.configYaml}
            onChange={setFileChanges} disabled={saving} />
        </fieldset>
        {error ? <p ref={errorMessage} tabIndex={-1} className={styles.error} role="alert">{error}</p> : null}
        <footer className={styles.footer}>
          {onDeleted ? <ProblemDeleteButton problemId={authoring.id} title={baseline?.title ?? authoring.title} disabled={saving} onDeleted={onDeleted} /> : null}
          <button type="button" className="button secondary" disabled={saving} onClick={close}>关闭</button>
          <button type="submit" className="button" disabled={saving} aria-keyshortcuts="Control+S Meta+S" title="保存（Ctrl/Cmd+S）">{saving ? '保存中…' : '保存修改'}</button>
        </footer>
      </form> : <>
        {error ? <p ref={errorMessage} tabIndex={-1} className={styles.error} role="alert">{error}</p> : <div className={styles.form} role="status"><LoaderCircle className="spin" size={18} /> 正在读取题目</div>}
        <footer className={styles.footer}><button type="button" className="button secondary" onClick={close}>关闭</button></footer>
      </>}
  </ProblemAuthoringWindow>;
}
