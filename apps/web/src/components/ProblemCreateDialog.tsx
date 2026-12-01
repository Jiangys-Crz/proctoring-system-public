'use client';

import { formatScore } from '@cwnupaa/proctor-shared';

import Link from 'next/link';
import { memo, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, CheckCircle2, Code2, FileQuestion, FileText, LoaderCircle, MessageSquare, Network, Plus, Trash2 } from 'lucide-react';
import { parseObjectiveContent } from '@cwnupaa/proctor-shared';
import { AUTHORING_LIMITS, compileProblemDraft, objectiveDraftMarkdown, objectiveQuestionMarkdown, programmingStatementTemplate, questionKindLabel, validateProblemDraft,
  type AuthoringIssue, type AuthoringQuestion, type AuthoringTest, type ProblemDraft, type QuestionKind } from '@/lib/problem-authoring';
import { parseProblemAuthoringContent, type ProblemAuthoringContent } from '@/lib/problem-authoring-content';
import { MarkdownComposer, MarkdownContent } from './MarkdownComposer';
import { HydroProblemStatement } from './HydroProblemStatement';
import { ProblemAuthoringFiles, authoringRequest, emptyAuthoringFileChanges, hasAuthoringFileChanges, hasTestdataZip,
  type AuthoringFile, type AuthoringFileChanges } from './ProblemAuthoringFiles';
import { useManualProblemCase } from './ManualProblemCase';
import { ProblemJudgeSettings, initialJudgeYaml, judgeModeOfYaml, judgeModes, judgeYamlIssue, type JudgeMode } from './ProblemJudgeSettings';
import { ProblemDeleteButton } from './ProblemDeleteButton';
import { useProblemAuthoringImages } from './useProblemAuthoringImages';
import { api } from './api';
import { ProblemAuthoringPage } from './ProblemAuthoringPage';
import styles from './ProblemCreateDialog.module.css';

type Result = { complete: boolean; id: string; domain?: string; ready?: number; files?: number; total?: number };
type Submission = { requestId: string; body: Record<string, unknown>; files: AuthoringFileChanges; configYaml?: string };
type ProblemEdit = { id: string; draft: ProblemDraft; revisionId: string; pid: string; tags: string[];
  content: string; configYaml: string; files: AuthoringFile[] };
const id = () => {
  // Intranet HTTP pages may not expose randomUUID; getRandomValues also works there.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const newTest = (): AuthoringTest => ({ id: id(), input: '', output: '', emptyInput: false, emptyOutput: false, score: 10 });
const newQuestion = (kind: QuestionKind): AuthoringQuestion => ({ id: id(), kind, content: '', score: 5, answers: [], answerText: '',
  options: ['single', 'multiple'].includes(kind) ? Array.from({ length: 4 }, () => ({ id: id(), content: '' })) : [] });
const problemTypes = [
  { type: 'default', icon: Code2, description: '编译并运行选手程序，使用 testlib 比较答案。' },
  { type: 'interactive', icon: MessageSquare, description: '选手程序与 testlib 交互器双向通信。' },
  { type: 'communication', icon: Network, description: '多个选手进程通过通信管理器交换数据。' },
  { type: 'submit_answer', icon: FileText, description: '递交答案正文、单个文件或 ZIP，使用 testlib 比较。' },
  { type: 'objective', icon: FileQuestion, description: '使用单选、多选、判断和填空组成题组。' },
] satisfies { type: JudgeMode; icon: typeof Code2; description: string }[];

const ObjectivePreview = memo(function ObjectivePreview({ content, problemId, imageUrls }: {
  content: string; problemId?: string; imageUrls: ReadonlyMap<string, string>;
}) {
  return <div className={styles.preview}>{parseObjectiveContent(content).blocks.map((block, i) => 'markdown' in block
    ? <MarkdownContent key={`m-${i}`} content={block.markdown} problemId={problemId} imageUrls={imageUrls} />
    : <div className={styles.previewControl} key={`q-${block.question.id}`}>{block.question.kind === 'input'
      ? <input aria-label={`小题 ${block.question.id} 作答预览`} placeholder="请输入答案（仅预览）" disabled />
      : block.question.options.map((option, j) => <div className={styles.previewOption} key={j}><input aria-label={`选项 ${String.fromCharCode(65 + j)}`} type={block.question.kind === 'multiselect' ? 'checkbox' : 'radio'} disabled /><b>{String.fromCharCode(65 + j)}.</b><MarkdownContent content={option} problemId={problemId} imageUrls={imageUrls} /></div>)}</div>)}</div>;
});

export function ProblemCreateEditor({ onClose, onSaved, editing, onDeleted }: {
  onClose: () => void; onSaved?: (id: string) => void; editing?: ProblemEdit; onDeleted?: () => void;
}) {
  const [draft, setDraft] = useState<ProblemDraft | null>(editing?.draft ?? null);
  const [configYaml, setConfigYaml] = useState<string>();
  const [rawStatement, setRawStatement] = useState<ProblemAuthoringContent>();
  const [fileChanges, setFileChanges] = useState(emptyAuthoringFileChanges);
  const manualCase = useManualProblemCase(setFileChanges);
  const [pid, setPid] = useState(editing?.pid ?? '');
  const [tags, setTags] = useState(editing?.tags.join('，') ?? '');
  const [issues, setIssues] = useState<AuthoringIssue[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false), busyRef = useRef(false);
  const [frozen, setFrozen] = useState<Submission | null>(null);
  const [saved, setSaved] = useState<Result | null>(null);
  const [progress, setProgress] = useState('');
  const [adding, setAdding] = useState(false), [preview, setPreview] = useState(false);
  const [testDraft, setTestDraft] = useState<AuthoringTest | null>(null), [testIssues, setTestIssues] = useState<AuthoringIssue[]>([]);
  const images = useProblemAuthoringImages();
  const testInitial = useRef('');
  const testReturnFocus = useRef<HTMLElement>(null);
  const testDialog = useRef<HTMLElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const firstProblemType = useRef<HTMLButtonElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const savedLink = useRef<HTMLAnchorElement>(null);
  const dirty = !!draft && !saved && (!editing || draft !== editing.draft || pid !== editing.pid || tags !== editing.tags.join('，')
    || configYaml !== undefined || hasAuthoringFileChanges(fileChanges));
  const locked = busy || !!frozen;
  const close = () => {
    if (busyRef.current) return;
    if (dirty && !window.confirm(frozen ? '保存尚未完成，离开会丢失本次编辑进度。确定离开？' : '题目尚未保存，确定离开？')) return;
    onClose();
  };
  useEffect(() => {
    if (!dirty) return;
    const leave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', leave); return () => window.removeEventListener('beforeunload', leave);
  }, [dirty]);
  useEffect(() => {
    if (!testDraft) return;
    const previous = testReturnFocus.current;
    const frame = requestAnimationFrame(() => testDialog.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [testDraft?.id]);
  useEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);
  useEffect(() => {
    if (saved) savedLink.current?.focus();
  }, [saved]);
  const fieldError = (path: string, list = issues) => {
    const match = list.find(i => i.path === path || i.path.startsWith(path + '.'));
    return match ? <small className={styles.fieldError} role="alert">{match.message}</small> : null;
  };
  function choose(mode: JudgeMode) {
    setDraft(mode === 'objective' ? { kind: 'objective', title: '', questions: [] }
      : { kind: 'programming', title: '', content: programmingStatementTemplate, timeMs: 1000, memoryMb: 256, tests: [] });
    setConfigYaml(mode === 'objective' ? undefined : initialJudgeYaml(mode));
    requestAnimationFrame(() => titleField.current?.focus());
    setIssues([]); setError('');
  }
  function continueCreating() {
    images.clear();
    setDraft(null); setFrozen(null); setSaved(null); setPreview(false); setError('');
    setConfigYaml(undefined); setRawStatement(undefined); setFileChanges(emptyAuthoringFileChanges);
    requestAnimationFrame(() => firstProblemType.current?.focus());
  }
  function enableYaml() {
    if (!draft) return;
    if (draft.kind === 'objective') {
      const original = editing?.draft;
      if (editing && original?.kind === 'objective') {
        if (draft.questions !== original.questions || draft.closingMarkdown !== original.closingMarkdown) {
          setError('请先保存小题修改，再切换到 YAML 配置'); return;
        }
        const source = parseProblemAuthoringContent(editing.content);
        setRawStatement(source);
        setDraft({ kind: 'programming', title: draft.title, content: source.text, timeMs: 1000, memoryMb: 256, tests: [] });
        setConfigYaml(editing.configYaml);
        setIssues([]);
        setError('');
        return;
      }
      const errors = draft.questions.length ? validateProblemDraft(draft) : [];
      if (errors.length) { setIssues(errors); setError('请先补齐已添加的小题'); return; }
      const config = draft.questions.length ? compileProblemDraft(draft).configText : initialJudgeYaml('objective');
      setDraft({ kind: 'programming', title: draft.title, content: objectiveDraftMarkdown(draft), timeMs: 1000, memoryMb: 256, tests: [] });
      setConfigYaml(config);
    } else {
      const original = editing?.draft;
      if (original?.kind === 'programming' && (draft.tests !== original.tests || draft.timeMs !== original.timeMs || draft.memoryMb !== original.memoryMb)) {
        setError('请先保存测试点和限制的修改，再切换到 YAML 配置'); return;
      }
      setConfigYaml(editing?.configYaml || initialJudgeYaml('default'));
    }
    setIssues([]);
    setError('');
  }
  function updateQuestion(key: string, patch: Partial<AuthoringQuestion> | ((question: AuthoringQuestion) => Partial<AuthoringQuestion>)) {
    setDraft(current => current?.kind === 'objective' ? {
      ...current, questions: current.questions.map(q => q.id === key ? { ...q, ...(typeof patch === 'function' ? patch(q) : patch) } : q),
    } : current);
  }
  function moveQuestion(index: number, delta: number) {
    if (draft?.kind !== 'objective') return;
    const questions = [...draft.questions]; [questions[index], questions[index + delta]] = [questions[index + delta], questions[index]];
    setDraft({ ...draft, questions }); setIssues([]);
  }
  function openTest(test?: AuthoringTest) {
    testReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const next = test ? { ...test } : newTest(); setTestDraft(next); testInitial.current = JSON.stringify(next); setTestIssues([]);
  }
  function closeTest() {
    if (testDraft && JSON.stringify(testDraft) !== testInitial.current && !window.confirm('测试点尚未加入题目，确定放弃本次测试点编辑？')) return;
    setTestDraft(null); setTestIssues([]);
  }
  function saveTest() {
    if (draft?.kind !== 'programming' || !testDraft) return;
    const number = draft.tests.some(t => t.id === testDraft.id) ? draft.tests.findIndex(t => t.id === testDraft.id) + 1 : draft.tests.length + 1;
    const errors = validateProblemDraft({ ...draft, tests: [testDraft] }).filter(i => i.path.startsWith('tests')).map(i => ({ ...i, message: i.message.replace('测试点 1', `测试点 ${number}`) }));
    if (errors.length) { setTestIssues(errors); return; }
    const exists = draft.tests.some(t => t.id === testDraft.id);
    setDraft({ ...draft, tests: exists ? draft.tests.map(t => t.id === testDraft.id ? testDraft : t) : [...draft.tests, testDraft] });
    setTestDraft(null); setTestIssues([]); setIssues([]);
  }
  async function save() {
    if (!draft || busyRef.current || saved) return;
    if (testDraft) { setError('请先保存或取消正在编辑的测试点'); return; }
    let serializedDraft = '';
    const raw = configYaml !== undefined;
    const rawData = raw && draft.kind === 'programming'
      ? { title: draft.title.trim(), content: rawStatement?.serialize(draft.content) ?? draft.content } : undefined;
    if (!frozen) {
      const errors = raw && draft.kind === 'programming' ? [
        ...(!draft.title.trim() ? [{ path: 'title', message: '请填写题目名称' }] : []),
        ...(!draft.content.trim() || draft.content === programmingStatementTemplate
          ? [{ path: 'content', message: '请填写实际题目描述' }] : []),
        ...(new TextEncoder().encode(rawData?.content ?? draft.content).length > 2 * 1024 * 1024
          ? [{ path: 'content', message: '题目描述不能超过 2 MiB' }] : []),
      ] : validateProblemDraft(draft);
      if (errors.length) { setIssues(errors); setError('请修改标出的字段、小题或测试点'); return; }
      const configError = configYaml === undefined || hasTestdataZip(fileChanges) ? '' : judgeYamlIssue(configYaml);
      if (configError) { setError(configError); return; }
      serializedDraft = JSON.stringify(draft);
      if (new TextEncoder().encode(serializedDraft).length > 6 * 1024 * 1024) { setError('题目及测试数据总量不能超过 6 MiB'); return; }
    }
    busyRef.current = true; setBusy(true); setError(''); setIssues([]);
    try {
      if (editing) {
        await api(`/api/problems/${encodeURIComponent(editing.id)}/authoring`, {
          method: 'PATCH',
          timeoutMs: 120000,
          body: authoringRequest({
            draft: raw || draft === editing.draft ? undefined : draft,
            ...rawData,
            images: await images.serialize(serializedDraft),
            revisionId: editing.revisionId,
            pid,
            tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
          }, fileChanges, configYaml)
        });
        onSaved?.(editing.id);
        return;
      }
      const submission = frozen || { requestId: id(), files: fileChanges, configYaml, body: {
        ...(rawData ?? { draft }),
        images: await images.serialize(serializedDraft),
      } };
      setFrozen(submission);
      for (let step = 0; step < 500; step++) {
        const result = await api<Result>('/api/problems/create', { method: 'POST', timeoutMs: 120000,
          body: step === 0 ? authoringRequest({ ...submission.body, requestId: submission.requestId }, submission.files, submission.configYaml)
            : JSON.stringify({ requestId: submission.requestId }) });
        if (result.complete) { setSaved(result); setProgress(''); onSaved?.(result.id); return; }
        setProgress(`正在保存后台资料 ${result.ready ?? 0} / ${result.files ?? '…'}，请保留此页面`);
      }
      throw new Error('本批保存尚未结束，进度已保留，请继续保存');
    } catch (cause) {
      setError(cause instanceof DOMException && cause.name === 'AbortError' ? '保存请求超时，内容已保留，请重试'
        : cause instanceof Error ? cause.message : '保存未完成，内容和进度已保留，请重试');
    } finally { busyRef.current = false; setBusy(false); }
  }
  const items = draft?.kind === 'objective' ? draft.questions : draft?.tests || [];
  const total = items.reduce((sum, item) => sum + (Number.isFinite(item.score) ? item.score : 0), 0);
  const previewContent = !preview ? '' : draft?.kind === 'objective' ? objectiveDraftMarkdown(draft) : draft?.content || '';
  const previewImages = { problemId: editing?.id, imageUrls: images.previewUrls };
  const markdown = { ...previewImages, problemAuthoring: true, onUploadImage: images.uploadImage };
  const testStep = testDraft && draft?.kind === 'programming' ? {
    title: draft.tests.some(t => t.id === testDraft.id) ? `编辑测试点 ${draft.tests.findIndex(t => t.id === testDraft.id) + 1}` : `添加测试点 ${draft.tests.length + 1}`,
    onClose: closeTest, onSave: saveTest,
    children: <section ref={testDialog} tabIndex={-1} aria-labelledby="authoring-title" className={styles.testEditor}>
      {(['input', 'output'] as const).map(key => { const flag = key === 'input' ? 'emptyInput' : 'emptyOutput'; return <div className={styles.field} key={key}><label>{key === 'input' ? '输入数据' : '预期输出'}<textarea rows={7} value={testDraft[key]} maxLength={AUTHORING_LIMITS.testText} disabled={testDraft[flag]} spellCheck={false} onChange={event => setTestDraft({ ...testDraft, [key]: event.target.value })} /></label><label className={styles.emptyConfirm}><input type="checkbox" checked={testDraft[flag]} onChange={event => { if (event.target.checked && testDraft[key] !== '' && !window.confirm('确认使用空内容会清除此字段已填写的数据，是否继续？')) return; setTestDraft({ ...testDraft, [flag]: event.target.checked, ...(event.target.checked ? { [key]: '' } : {}) }); }} />明确使用空{key === 'input' ? '输入' : '输出'}（0 字节）</label>{fieldError(`tests.0.${key}`, testIssues)}</div>; })}
      <label className={styles.score}>测试点分值<input type="number" min={1} max={100} step={1} value={testDraft.score} onChange={event => setTestDraft({ ...testDraft, score: Number(event.target.value) })} /></label>{fieldError('tests.0.score', testIssues)}<div className={styles.actions}><button className="button secondary" onClick={closeTest}>取消</button><button className="button" onClick={saveTest}>保存测试点</button></div>
    </section>,
  } : undefined;
  const mode = configYaml === undefined ? draft?.kind === 'objective' ? 'objective' : 'default' : judgeModeOfYaml(configYaml);
  const title = editing ? '编辑题目' : draft && mode ? `创建${judgeModes[mode]}` : '创建题目';
  return <ProblemAuthoringPage title={title} backLabel={editing ? '返回题目' : '返回题库'} sections={Boolean(draft && !saved)}
    closingDisabled={busy} onClose={close} onSave={draft && !saved ? () => void save() : undefined} step={testStep ?? manualCase.step}>
      {saved ? <div className={styles.success}><CheckCircle2 size={34} /><h3>题目已创建</h3><p>{formatScore(saved.total)} 分</p><Link ref={savedLink} className="button" href={`/dashboard/problems/${saved.id}`}>查看已创建题目</Link><button className="button secondary" onClick={continueCreating}>继续创建</button></div>
        : !draft ? <div className={styles.types}>{problemTypes.map(({ type, icon: Icon, description }, index) =>
          <button ref={index === 0 ? firstProblemType : undefined} key={type} type="button" className="card" onClick={() => choose(type)}>
            <span className={styles.typeIcon}><Icon size={23} aria-hidden="true" /></span><strong>{judgeModes[type]}</strong><span>{description}</span><ArrowRight size={16} className={styles.typeArrow} aria-hidden="true" /></button>)}</div>
        : <>
          <fieldset disabled={locked} className={styles.form} id="problem-content" tabIndex={-1}>
            <label className={styles.field}>{draft.kind === 'objective' ? '题组标题' : '题目名称'}<input ref={titleField} value={draft.title} maxLength={200} onChange={event => setDraft({ ...draft, title: event.target.value })} placeholder={draft.kind === 'objective' ? '例如：2026年C语言程序设计单选题' : '请输入题目名称'} aria-invalid={issues.some(i => i.path === 'title')} />{fieldError('title')}</label>
            {editing ? <div className={styles.parameters}>
              <label>题号<input value={pid} maxLength={100} onChange={event => setPid(event.target.value)} /></label>
              <label>标签<input value={tags} onChange={event => setTags(event.target.value)} placeholder="用逗号分隔多个标签" /></label>
            </div> : null}
            {configYaml === undefined ? <div className={styles.summary}><strong>{draft.kind === 'objective' ? '小题' : '测试点'}数量：{items.length}</strong><strong>总分：{formatScore(total)} 分</strong><span>每项 1～100 整数分，总分直接求和。</span></div> : null}{fieldError('total')}
            {draft.kind === 'objective' ? <>
              {draft.questions.map((q, index) => <section className={`card ${styles.item}`} key={q.id}>
                <div className={styles.itemHeader}><h3>小题 {index + 1} · {questionKindLabel[q.kind]}</h3><div className={styles.actions}><button type="button" className="button secondary" aria-label={`上移小题 ${index + 1}`} disabled={!index} onClick={() => moveQuestion(index, -1)}><ArrowUp size={15} /></button><button type="button" className="button secondary" aria-label={`下移小题 ${index + 1}`} disabled={index === draft.questions.length - 1} onClick={() => moveQuestion(index, 1)}><ArrowDown size={15} /></button><button className="button secondary" onClick={() => { if (window.confirm(`确定删除小题 ${index + 1}？`)) { setDraft({ ...draft, questions: draft.questions.filter(item => item.id !== q.id) }); setIssues([]); } }}><Trash2 size={15} />删除</button></div></div>
                <label className={styles.score}>小题分值<input type="number" min={1} max={100} step={1} value={q.score} onChange={event => updateQuestion(q.id, { score: Number(event.target.value) })} /></label>{fieldError(`questions.${index}.score`)}
                {q.kind === 'multiple' ? <label className={styles.score}>多选计分<select value={q.partialCredit === false ? 'all' : 'partial'} onChange={event => updateQuestion(q.id, { partialCredit: event.target.value === 'partial' })}><option value="partial">有部分分</option><option value="all">无部分分</option></select>{fieldError(`questions.${index}.partialCredit`)}</label> : null}
                <div className={styles.field}><span>题目描述</span><MarkdownComposer {...markdown} value={q.content} maxLength={AUTHORING_LIMITS.text} onChange={content => updateQuestion(q.id, { content })} disabled={locked} rows={5} />{fieldError(`questions.${index}.content`)}</div>
                {q.kind === 'single' || q.kind === 'multiple' ? <div className={styles.options}>{q.options.map((option, j) => <div className={styles.option} key={option.id}><div className={styles.optionHeader}><label><input type={q.kind === 'single' ? 'radio' : 'checkbox'} name={`standard-${q.id}`} checked={q.answers.includes(option.id)} onChange={() => updateQuestion(q.id, { answers: q.kind === 'single' ? [option.id] : q.answers.includes(option.id) ? q.answers.filter(answer => answer !== option.id) : [...q.answers, option.id] })} /><strong>选项 {String.fromCharCode(65 + j)}</strong> · 标准答案</label><button type="button" className="button secondary" disabled={q.options.length <= 2} onClick={() => { updateQuestion(q.id, { options: q.options.filter(o => o.id !== option.id), answers: q.answers.filter(answer => answer !== option.id) }); setIssues([]); }}><Trash2 size={14} />删除选项</button></div><MarkdownComposer {...markdown} rows={3} value={option.content} maxLength={AUTHORING_LIMITS.optionText} disabled={locked} onChange={content => updateQuestion(q.id, current => ({ options: current.options.map(o => o.id === option.id ? { ...o, content } : o) }))} />{fieldError(`questions.${index}.options.${j}`)}</div>)}<button className="button secondary" disabled={q.options.length >= AUTHORING_LIMITS.options} onClick={() => updateQuestion(q.id, { options: [...q.options, { id: id(), content: '' }] })}><Plus size={15} />添加选项</button>{fieldError(`questions.${index}.answers`)}</div>
                  : q.kind === 'boolean' ? <label className={styles.field}>标准答案<select value={q.answers[0] || ''} onChange={event => updateQuestion(q.id, { answers: event.target.value ? [event.target.value] : [] })}><option value="">请选择</option><option value="true">正确</option><option value="false">错误</option></select>{fieldError(`questions.${index}.answers`)}</label>
                  : <label className={styles.field}>标准答案<input value={q.answerText} maxLength={2000} onChange={event => updateQuestion(q.id, { answerText: event.target.value })} placeholder="单行精确匹配答案；不填写正则表达式" />{fieldError(`questions.${index}.answerText`)}</label>}
                <details className={styles.singlePreview}><summary>预览本小题（不显示标准答案）</summary><ObjectivePreview content={objectiveQuestionMarkdown(q, index)} {...previewImages} /></details>
              </section>)}
              {fieldError('questions')}
              {draft.closingMarkdown !== undefined ? <div className={styles.field}>
                <span>题组补充说明</span>
                <MarkdownComposer {...markdown} rows={5} value={draft.closingMarkdown} maxLength={AUTHORING_LIMITS.text} disabled={locked} onChange={closingMarkdown => setDraft(current => current?.kind === 'objective' ? { ...current, closingMarkdown } : current)} />
                {fieldError('closingMarkdown')}
              </div> : null}
              <div><button className="button secondary" disabled={draft.questions.length >= AUTHORING_LIMITS.items} onClick={() => setAdding(!adding)}><Plus size={16} />添加题型</button>{adding ? <div className={styles.addMenu}>{(['multiple', 'single', 'boolean', 'fill'] as const).map(kind => <button className="button secondary" key={kind} onClick={() => { setDraft({ ...draft, questions: [...draft.questions, newQuestion(kind)] }); setAdding(false); }}>{questionKindLabel[kind]}</button>)}</div> : null}</div>
            </> : <>
              <div className={`${styles.field} ${styles.primaryStatement}`}>
                <span>题目描述</span>
                <MarkdownComposer {...markdown} value={draft.content} maxLength={configYaml !== undefined ? 2 * 1024 * 1024 : AUTHORING_LIMITS.text} disabled={locked} rows={15}
                  onChange={content => setDraft(current => current?.kind === 'programming' ? { ...current, content } : current)}
                  renderPreview={content => <HydroProblemStatement content={content} html={false} contentIsLocalized {...previewImages} />} />
                {fieldError('content')}<small>公开样例请写入题面，例如成对的 input1／output1 代码块；后台测试点不会自动添加到题面。</small>
              </div>
              {configYaml === undefined ? <>
                <div className={styles.parameters}><label>时间限制（ms）<input type="number" min={1} max={60000} value={draft.timeMs} onChange={event => setDraft({ ...draft, timeMs: Number(event.target.value) })} />{fieldError('timeMs')}</label><label>内存限制（MiB）<input type="number" min={1} max={4096} value={draft.memoryMb} onChange={event => setDraft({ ...draft, memoryMb: Number(event.target.value) })} />{fieldError('memoryMb')}</label></div>
                <section className={styles.tests}><div className={styles.itemHeader}><h3>后台测试数据</h3><button className="button secondary" disabled={draft.tests.length >= AUTHORING_LIMITS.items} onClick={() => openTest()}><Plus size={15} />添加测试点</button></div><p className={styles.note}>每个测试点对应一个独立子任务，单独计分并求和。答案由 testlib 比较。测试数据和预期输出仅供管理员查看。</p>
                  {draft.tests.map((test, i) => <div className={styles.testRow} key={test.id}><strong>测试点 {i + 1}</strong><span>{formatScore(test.score)} 分</span><span>输入 {test.input.length} 字符／输出 {test.output.length} 字符</span><button className="button secondary" onClick={() => openTest(test)}>编辑</button><button className="button secondary" onClick={() => { if (window.confirm(`确定删除测试点 ${i + 1}？`)) { setDraft({ ...draft, tests: draft.tests.filter(t => t.id !== test.id) }); setIssues([]); } }}><Trash2 size={14} />删除</button>{fieldError(`tests.${i}`)}</div>)}{!draft.tests.length ? <p className="muted">尚未添加测试点</p> : null}{fieldError('tests')}
                </section>
              </> : null}
            </>}
            <ProblemJudgeSettings configYaml={configYaml ?? editing?.configYaml ?? ''} files={editing?.files ?? []} fileChanges={fileChanges}
              onChange={setConfigYaml} disabled={locked} structured={configYaml === undefined} onEnableYaml={enableYaml} />
            <ProblemAuthoringFiles files={editing?.files ?? []} changes={fileChanges} configYaml={configYaml ?? editing?.configYaml}
              onChange={setFileChanges} onAddManualCase={mode === 'default' && configYaml !== undefined ? manualCase.open : undefined} disabled={locked} />
          </fieldset>
          <div className={styles.previewActions}><button className="button secondary" onClick={() => setPreview(!preview)}>{preview ? '收起最终预览' : draft.kind === 'objective' ? '预览整个题组' : '预览最终题面'}</button></div>
          {preview ? <section className={`card ${styles.fullPreview}`}><h3>答题者看到的内容</h3><h2>{draft.title || '未命名题目'}</h2>{mode === 'objective' ? <ObjectivePreview content={previewContent} {...previewImages} /> : <HydroProblemStatement content={previewContent} html={false} contentIsLocalized {...previewImages} />}</section> : null}
          {frozen && !busy ? <p className={styles.note}>本次创建已进入保存阶段，内容已固定。失败时会保留输入和恢复进度，请点击“继续保存”；重试沿用同一编号。</p> : null}
          {error ? <p ref={errorMessage} tabIndex={-1} className={styles.error} role="alert">{error}</p> : null}
          <footer className={styles.footer}>
            <span role="status">{busy ? progress || '正在保存…' : '测试数据和公开附件合计不超过 48 MiB'}</span>
            {editing && onDeleted ? <ProblemDeleteButton problemId={editing.id} title={editing.draft.title} disabled={locked} onDeleted={onDeleted} /> : null}
            <button className="button secondary" disabled={busy} onClick={close}>关闭</button>
            <button className="button" disabled={busy} aria-keyshortcuts="Control+S Meta+S" title="保存（Ctrl/Cmd+S）" onClick={() => void save()}>
              {busy ? <LoaderCircle className="spin" size={16} /> : null}{busy ? '保存中…' : editing ? '保存修改' : frozen ? '继续保存' : '创建并保存'}
            </button>
          </footer>
        </>}
  </ProblemAuthoringPage>;
}
