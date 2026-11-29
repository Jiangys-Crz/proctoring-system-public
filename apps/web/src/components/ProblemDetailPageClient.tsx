'use client';

import { formatScore } from '@cwnupaa/proctor-shared';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { CheckCircle2, ChevronRight, FileEdit, LoaderCircle, RotateCcw, Send, Trash2, XCircle } from 'lucide-react';
import { api } from './api';
import { CodePreview } from './CodeHighlight';
import { SubmissionConfirmDialog } from './SubmissionConfirmDialog';
import { ProblemEditDialog } from './ProblemEditDialog';
import { hydroStatusIsAwaiting } from '@/lib/hydro-status';
import { sanitizeStatementHtml, statementAttachmentHref, problemTypeLabel, parseObjectiveContent, serializeObjectiveAnswers } from '@cwnupaa/proctor-shared';

type Problem = { id: string; pid: string; title: string; content: string | Record<string, string>; html: boolean; config: Record<string, any>; tags: string[]; difficulty: number; score?: number; sourceDeleted?: boolean };
type RecordData = { id: string; lang: string; code?: string; status?: number; statusText: string; score: number; time: number; memory: number; testCases: unknown[]; judgeAt?: string | null; createdAt?: string };
type ObjectiveQuestion = { id: string; kind: 'select' | 'multiselect' | 'input'; options: string[] };
const languageNames: Record<string, string> = { cc: 'C++', cpp: 'C++', 'cpp.gcc': 'C++ (GCC)', 'cpp.g++17': 'C++17', c: 'C', py: 'Python 3', python: 'Python', java: 'Java', js: 'JavaScript', ts: 'TypeScript', go: 'Go', rs: 'Rust', php: 'PHP', kt: 'Kotlin', swift: 'Swift', hs: 'Haskell', rb: 'Ruby', pas: 'Pascal', _: '提交答案' };
const languageLabel = (value: string) => languageNames[value] || value.replace(/\./g, ' · ');
function limitLabel(value: unknown, unit: string) { if (typeof value === 'string' && value.trim()) return value.trim(); const number = Number(value); return Number.isFinite(number) && number > 0 ? `${number} ${unit}` : '—'; }
const isPending = (record: RecordData) => hydroStatusIsAwaiting(record.statusText, record.status, record.judgeAt);
function submissionDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const datePart = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  const timePart = [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':');
  return `${datePart} ${timePart}`;
}
function markdownContent(content: Problem['content']) { if (typeof content === 'string') { try { const parsed = JSON.parse(content); if (parsed && typeof parsed === 'object') return String(parsed.zh || parsed['zh-CN'] || parsed.en || Object.values(parsed)[0] || ''); } catch { /* plain Markdown */ } return content; } return String(content.zh || content['zh-CN'] || content.en || Object.values(content)[0] || ''); }
const parseObjective = parseObjectiveContent;
const yamlAnswer = serializeObjectiveAnswers;
type HydroSample = { input?: string; output?: string };
function parseHydroSamples(content: string) {
  const samples: Record<string, HydroSample> = {}; const tokenPattern = /```(input|output)(\d*)\s*\n([\s\S]*?)```/gi; const markdown = content.replace(tokenPattern, (_all, kind: string, index: string, value: string) => { const key = index || '1'; samples[key] ||= {}; samples[key][kind.toLowerCase() as 'input' | 'output'] = value.trimEnd(); return `\n\n[[HYDRO_SAMPLE_${key}]]\n\n`; });
  return { markdown, samples };
}
function MarkdownCode({ inline, className, children }: any) { const source = String(children); const language = className?.match(/language-([\w.+-]+)/)?.[1] || 'text'; const isInline = inline === true || (inline === undefined && !className && !source.endsWith('\n')); const code = source.replace(/\n$/, ''); return isInline ? <code className="hydro-inline-code">{children}</code> : <CodePreview code={code} language={language} showLineNumbers />; }
function imageProxyUrl(source: string, problemId: string) {
  if (!source || /^(https?:|data:|blob:|\/\/|\/api\/problems\/)/i.test(source)) return source;
  const name = source.replace(/^file:\/\//i, '').split(/[?#]/, 1)[0].split('/').filter(Boolean).at(-1);
  if (!name) return source;
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch { /* Keep the original file name. */ }
  return `/api/problems/${encodeURIComponent(problemId)}/file/${encodeURIComponent(decoded)}`;
}
function markdownUrlTransform(url: string, key: string, node: Readonly<{ tagName?: string }>, problemId: string) {
  const transformed = key === 'src' && node.tagName === 'img' ? imageProxyUrl(url, problemId) : key === 'href' ? statementAttachmentHref(url, problemId) : url;
  return defaultUrlTransform(transformed);
}
function normalizeHtmlImages(html: string, problemId: string) { return sanitizeStatementHtml(html, { rewriteImageUrl: source => imageProxyUrl(source, problemId), rewriteLinkUrl: source => statementAttachmentHref(source, problemId) }); }
function HydroMarkdownContent({ content, problemId }: { content: string; problemId: string }) { const parsed = parseHydroSamples(content); const chunks = parsed.markdown.split(/(\[\[HYDRO_SAMPLE_[^\]]+\]\])/g); return <>{chunks.map((chunk, index) => { const token = chunk.match(/^\[\[HYDRO_SAMPLE_(.+)\]\]$/); if (!token) return chunk ? <div className="hydro-markdown" key={index}><ReactMarkdown urlTransform={(url, key, node) => markdownUrlTransform(url, key, node, problemId)} components={{ code: MarkdownCode, img: ({ src, alt }: any) => <img src={String(src || '')} alt={alt || ''} loading="lazy" /> }} remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>{chunk}</ReactMarkdown></div> : null; const sample = parsed.samples[token[1]] || {}; return <div className="hydro-sample" key={index}><div className="hydro-sample-title">样例 {token[1]}</div><div className="hydro-sample-grid">{sample.input !== undefined ? <div><span>输入</span><CodePreview code={sample.input} language="text" copyable /></div> : null}{sample.output !== undefined ? <div><span>输出</span><CodePreview code={sample.output} language="text" copyable /></div> : null}</div></div>; })}</>; }

export function ProblemDetailPageClient({ problemId, canManage = false, examId }: { problemId: string; canManage?: boolean; examId?: string }) {
  const [problem, setProblem] = useState<Problem | null>(null); const [record, setRecord] = useState<RecordData | null>(null); const [answers, setAnswers] = useState<Record<string, string | string[]>>({}); const [error, setError] = useState(''); const [loading, setLoading] = useState(true); const [submitting, setSubmitting] = useState(false); const [showSubmit, setShowSubmit] = useState(false); const [rejudging, setRejudging] = useState(false); const [rejudgeMessage, setRejudgeMessage] = useState('');
  const contextQuery = examId ? `?examId=${encodeURIComponent(examId)}` : '';
  const submitPath = `/dashboard/problems/${problemId}/submit${contextQuery}`;
  const recordsPath = `/dashboard/problems/${problemId}/records${contextQuery}`;
  const [editing, setEditing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [archiving, setArchiving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api<Problem>(`/api/problems/${encodeURIComponent(problemId)}${contextQuery}`, { signal: controller.signal, cache: 'no-store' })
      .then(problem => { setProblem(problem); setError(''); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '题目加载失败'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [problemId, contextQuery, revision]);
  async function archiveProblem() {
    if (!problem || archiving || !window.confirm(`确定归档「${problem.title}」？`)) return;
    setArchiving(true);
    try {
      await api(`/api/problems/${encodeURIComponent(problem.id)}`, { method: 'DELETE' });
      window.location.assign('/dashboard/problems');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '归档失败');
      setArchiving(false);
    }
  }
  const content = problem ? markdownContent(problem.content) : ''; const objective = useMemo(() => problem && problem.config?.type === 'objective' ? parseObjective(content) : { blocks: [{ markdown: content }], questions: [] }, [problem, content]); const isObjective = problem?.config?.type === 'objective';
  const answeredCount = objective.questions.filter(q => { const value = answers[q.id]; return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim()); }).length;
  useEffect(() => { if (!record || !isPending(record)) return; const timer = window.setInterval(async () => { try { const next = await api<RecordData>(`/api/problems/records/${record.id}`); setRecord(next); if (!isPending(next)) window.clearInterval(timer); } catch { window.clearInterval(timer); } }, 1500); return () => window.clearInterval(timer); }, [record?.id, record?.statusText, record?.judgeAt]);
  function updateAnswer(id: string, value: string | string[]) { setAnswers(previous => ({ ...previous, [id]: value })); }
  async function rejudgeProblem() {
    if (!problem || rejudging) return;
    setRejudging(true);
    setRejudgeMessage('');
    try {
      const result = await api<{ queued: number }>(`/api/problems/${problem.id}/rejudge`, { method: 'POST' });
      setRejudgeMessage(`已将 ${result.queued} 条提交加入重测队列`);
    } catch (cause) {
      setRejudgeMessage(cause instanceof Error ? cause.message : '重测失败');
    } finally {
      setRejudging(false);
    }
  }
  function openSubmit() {
    setError('');
    setShowSubmit(true);
  }
  async function submit() {
    if (!problem || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const result = await api<RecordData>(`/api/problems/${problem.id}`, { method: 'POST', body: JSON.stringify({ lang: '_', code: yamlAnswer(answers) }) });
      window.location.assign(`/dashboard/problems/${problem.id}/records/${result.id}${contextQuery}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败');
      setSubmitting(false);
    }
  }
  if (loading) return <div className="problem-loading"><LoaderCircle className="spin" size={19} /> 正在加载数据…</div>;
  if (!problem) return <div className="card problem-error">{error || '题目不存在或暂时无法访问'}</div>;
  const type = String(problem.config?.type || 'default'); const typeLabel = problemTypeLabel(type); const timeLimit = problem.config?.timeMax ?? problem.config?.timeLimit ?? problem.config?.time; const memoryLimit = problem.config?.memoryMax ?? problem.config?.memoryLimit ?? problem.config?.memory; const showJudge = Boolean(record); const isObjectiveType = type.toLowerCase() === 'objective';
  return <div className={`problem-detail-page${showJudge ? ' has-record' : ''}`} onCopy={event => { if (!(event.target as HTMLElement).closest('.hydro-sample')) event.preventDefault(); }}>
    {problem.sourceDeleted ? <div className="card">源题已删除，此处保留考试题面和历史成绩，不能重测。</div> : null}
    {error && !showSubmit ? <div className="card problem-error">{error}</div> : null}
    {showJudge ? <div className="hydro-record-page card"><div className="hydro-record-page-header"><div><span className="hydro-judge-eyebrow">SUBMISSION #{record!.id}</span><h2>提交记录</h2><p>{record!.createdAt ? submissionDateTime(record!.createdAt) : '刚刚提交'} · {languageLabel(record!.lang)}</p></div><div className={`hydro-record-status ${isPending(record!) ? 'pending' : record!.statusText === 'Accepted' ? 'accepted' : 'failed'}`}>{isPending(record!) ? <LoaderCircle className="spin" size={19} /> : record!.statusText === 'Accepted' ? <CheckCircle2 size={19} /> : <XCircle size={19} />}<strong>{isPending(record!) ? 'Waiting' : record!.statusText}</strong></div></div><div className="hydro-record-metrics"><div><span>状态</span><strong>{isPending(record!) ? 'Waiting' : record!.statusText}</strong></div><div><span>得分</span><strong>{formatScore(record!.score)}</strong></div><div><span>耗时</span><strong>{record!.time} ms</strong></div><div><span>内存</span><strong>{record!.memory} KB</strong></div></div><section className="hydro-record-code-section"><div className="hydro-record-section-title"><h3>提交内容</h3><span>{languageLabel(record!.lang)}</span></div><CodePreview code={record!.code || ''} language={record!.lang} /></section><details className="hydro-record-tests"><summary>查看测试点详情</summary><pre>{JSON.stringify(record!.testCases, null, 2)}</pre></details><div className="hydro-record-actions"><Link className="button" href={recordsPath}>查看我的提交</Link>{isObjective ? <button className="button" onClick={() => { setRecord(null); openSubmit(); }}><Send size={15} /> 再次提交</button> : <Link className="button" href={submitPath} aria-disabled={problem.sourceDeleted || undefined} onClick={event => { if (problem.sourceDeleted) event.preventDefault(); }}><Send size={15} /> 再次提交</Link>}</div></div> : null}
    <div className="problem-detail-layout"><article className="card hydro-problem-card"><div className="hydro-problem-content"><div className="problem-detail-heading"><div className="problem-heading-main"><h1><span className="problem-heading-pid">#{problem.pid}</span><span>{problem.title}</span></h1><div className="problem-heading-meta"><span className="problem-info-badge">题型：{typeLabel}</span>{!isObjectiveType ? <><span className="problem-info-badge">时间限制：{limitLabel(timeLimit, 'ms')}</span><span className="problem-info-badge">空间限制：{limitLabel(memoryLimit, 'MiB')}</span></> : null}</div></div></div>{problem.html ? <div className="problem-content" dangerouslySetInnerHTML={{ __html: normalizeHtmlImages(content, problem.id) }} /> : isObjective ? objective.blocks.map((block, index) => 'markdown' in block ? <HydroMarkdownContent key={`m-${index}`} content={block.markdown} problemId={problem.id} /> : <ObjectiveControl key={`q-${block.question.id}`} question={block.question} answer={answers[block.question.id]} problemId={problem.id} onChange={value => updateAnswer(block.question.id, value)} />) : <HydroMarkdownContent content={content} problemId={problem.id} />}</div></article>
      <aside className="problem-action-column">{isObjective ? <ObjectiveProgress questions={objective.questions} answeredCount={answeredCount} onJump={id => document.getElementById(`objective-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })} /> : null}<div className="card problem-action-menu"><h2>题目操作</h2>{canManage && !problem.sourceDeleted ? <><button className="problem-action-menu-item" type="button" onClick={() => setEditing(true)}><FileEdit size={15} /> 编辑题目</button><button className="problem-action-menu-item" type="button" onClick={() => void rejudgeProblem()} disabled={rejudging || problem.sourceDeleted}><RotateCcw size={15} className={rejudging ? 'spin' : ''} /> {rejudging ? '重测中…' : '重测整题'}</button>{!examId ? <button className="problem-action-menu-item" type="button" disabled={archiving} onClick={() => void archiveProblem()}><Trash2 size={15} /> {archiving ? '归档中…' : '归档题目'}</button> : null}</> : null}{isObjective ? <button className="problem-action-menu-item" type="button" disabled={problem.sourceDeleted} onClick={openSubmit}><Send size={15} /> 提交答案</button> : <Link className="problem-action-menu-item" href={submitPath} aria-disabled={problem.sourceDeleted || undefined} onClick={event => { if (problem.sourceDeleted) event.preventDefault(); }}><Send size={15} /> 提交代码</Link>}<Link className="problem-action-menu-item" href={recordsPath}><ChevronRight size={15} /> 提交记录</Link>{rejudgeMessage ? <p className="problem-rejudge-message">{rejudgeMessage}</p> : null}</div>{!showJudge ? <div className={`card problem-submit-card hydro-submit-closed ${isObjective ? '' : 'problem-submit-legacy'}`}><div className="hydro-submit-icon"><Send size={20} /></div><div><h2>{isObjective ? '提交答案' : '提交测评'}</h2><p>{isObjective ? '完成选择和填空后即可提交答案。' : '提交代码后可查看测评结果和提交记录。'}</p></div>{isObjective ? <button className="button hydro-open-submit" disabled={problem.sourceDeleted} onClick={openSubmit}>提交答案</button> : <Link className="button hydro-open-submit" href={submitPath} aria-disabled={problem.sourceDeleted || undefined} onClick={event => { if (problem.sourceDeleted) event.preventDefault(); }}>提交代码</Link>}<Link className="hydro-record-link" href={recordsPath}>查看我的提交记录 <ChevronRight size={14} /></Link></div> : <div className="card hydro-judge-card"><div className="hydro-judge-header"><div><span className="hydro-judge-eyebrow">JUDGE RESULT</span><h2>测评结果</h2></div><button className="icon-button" onClick={() => setRecord(null)} aria-label="关闭测评结果"><XCircle size={18} /></button></div><div className={`judge-status ${isPending(record!) ? 'pending' : record!.statusText === 'Accepted' ? 'accepted' : 'failed'}`}><strong>{isPending(record!) ? 'Waiting' : record!.statusText}</strong><span>{isPending(record!) ? '答案已提交，正在等待测评结果…' : '本次测评已完成'}</span></div><div className="judge-metrics"><div><span>得分</span><strong>{formatScore(record!.score)}</strong></div><div><span>耗时</span><strong>{record!.time} ms</strong></div><div><span>内存</span><strong>{record!.memory} KB</strong></div></div><CodePreview code={record!.code || ''} language={record!.lang} className="judge-record-code" /><Link className="button secondary" href={submitPath} aria-disabled={problem.sourceDeleted || undefined} onClick={event => { if (problem.sourceDeleted) event.preventDefault(); }}>再次提交</Link></div>}
      </aside>
    </div>
    {editing ? <ProblemEditDialog problemId={problem.id} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); setAnswers({}); setRevision(value => value + 1); }} /> : null}
    {showSubmit && !showJudge && isObjective ? <SubmissionConfirmDialog title="确认提交答案"
      description={`已完成 ${answeredCount} / ${objective.questions.length} 小题。未作答的小题按未答处理。`}
      busy={submitting} error={error} onCancel={() => { setShowSubmit(false); setError(''); }} onConfirm={() => void submit()} /> : null}
  </div>;
}

function ObjectiveOptionMarkdown({ content, problemId }: { content: string; problemId: string }) {
  return <div className="objective-option-markdown"><ReactMarkdown urlTransform={(url, key, node) => markdownUrlTransform(url, key, node, problemId)} components={{ p: ({ children }) => <span>{children}</span>, code: MarkdownCode, img: ({ src, alt }: any) => <img src={String(src || '')} alt={alt || ''} loading="lazy" /> }} remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>{content}</ReactMarkdown></div>;
}

function ObjectiveControl({ question, answer, problemId, onChange }: { question: ObjectiveQuestion; answer?: string | string[]; problemId: string; onChange: (value: string | string[]) => void }) {
  return <section className="objective-question" id={`objective-${question.id}`}>{question.kind === 'input' ? <input className="objective-fill-input" value={typeof answer === 'string' ? answer : ''} onChange={e => onChange(e.target.value)} placeholder="请输入答案" /> : <div className="objective-options">{question.options.map((option, index) => { const letter = String.fromCharCode(65 + index); const text = option; const checked = Array.isArray(answer) ? answer.includes(letter) : answer === letter; return <label className="objective-option" key={`${question.id}-${letter}`}><input type={question.kind === 'multiselect' ? 'checkbox' : 'radio'} name={`objective-${question.id}`} checked={checked} onChange={() => { if (question.kind !== 'multiselect') onChange(letter); else { const current = Array.isArray(answer) ? answer : []; onChange(current.includes(letter) ? current.filter(item => item !== letter) : [...current, letter]); } }} /><span className="objective-option-letter">{letter}</span><ObjectiveOptionMarkdown content={text} problemId={problemId} /></label>; })}</div>}</section>;
}

function ObjectiveProgress({ questions, answeredCount, onJump }: { questions: ObjectiveQuestion[]; answeredCount: number; onJump: (id: string) => void }) {
  return <div className="card objective-progress"><div className="objective-progress-head"><strong>答题进度</strong><span>{answeredCount} / {questions.length}</span></div><div className="objective-progress-bar"><span style={{ width: `${questions.length ? answeredCount / questions.length * 100 : 0}%` }} /></div><div className="objective-progress-list">{questions.map(question => <button key={question.id} className="objective-progress-item" onClick={() => onJump(question.id)}>{question.id}<span>{question.kind === 'input' ? '填空' : question.kind === 'multiselect' ? '多选' : '选择'}</span></button>)}</div></div>;
}
