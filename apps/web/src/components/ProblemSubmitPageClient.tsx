'use client';

import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { LoaderCircle, Send } from 'lucide-react';
import { api } from './api';
import { useProblemLanguages } from './useProblemLanguages';
import { CodeEditor } from './CodeHighlight';
import { SubmissionConfirmDialog } from './SubmissionConfirmDialog';

type Problem = { id: string; pid: string; title: string; config: Record<string, any>; tags: string[]; score?: number };
type RecordData = { id: string };

export function ProblemSubmitPageClient({ problemId, examId }: { problemId: string; examId?: string }) {
  const router = useRouter();
  const [problem, setProblem] = useState<Problem | null>(null); const [lang, setLang] = useState(''); const [code, setCode] = useState(''); const [error, setError] = useState(''); const [loading, setLoading] = useState(true); const [submitting, setSubmitting] = useState(false);
  const [answerFile, setAnswerFile] = useState<File>();
  const [confirm, setConfirm] = useState<{ lang: string; code: string; file?: File } | null>(null);
  const contextQuery = examId ? `?examId=${encodeURIComponent(examId)}` : '';
  const problemPath = `/dashboard/problems/${problemId}${contextQuery}`;
  useEffect(() => { api<Problem>(`/api/problems/${problemId}`).then(p => { setProblem(p);  }).catch(e => setError(e instanceof Error ? e.message : '题目加载失败')).finally(() => setLoading(false)); }, [problemId]);
  const { languages, languageNames: enabledNames, loading: loadingLanguages, error: languageError } = useProblemLanguages(problem, lang, setLang);
  async function submit() {
    if (!confirm || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      let body: FormData | string;
      if (confirm.file) {
        body = new FormData();
        body.set('file', confirm.file);
        body.set('lang', '_');
      } else body = JSON.stringify({ lang: confirm.lang, code: confirm.code });
      const record = await api<RecordData>(`/api/problems/${problemId}`, { method: 'POST', body });
      router.push(`/dashboard/problems/${problemId}/records/${record.id}${contextQuery}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败');
      setSubmitting(false);
    }
  }
  if (loading) return <div className="problem-loading"><LoaderCircle className="spin" size={19} /> 正在加载题目…</div>;
  if (!problem) return <div className="card problem-error">{error || '题目不存在'}</div>;
  if (problem.config?.type === 'objective') return <div className="problem-submit-page"><div className="card objective-submit-redirect"><h2>这是客观题</h2><p>请在题面选择选项或填写答案。</p></div></div>;
  const answer = problem.config?.type === 'submit_answer';
  const archive = answer && problem.config?.subType === 'multi';
  const invalidFile = answerFile && (!answerFile.size || answerFile.size > 8 * 1024 ** 2);
  const canSubmit = answer ? answerFile ? !invalidFile : !archive && Boolean(code.trim())
    : !loadingLanguages && languages.includes(lang) && Boolean(code.trim());
  return <div className="problem-submit-page"><div className="problem-submit-page-grid"><section className="card hydro-submit-form">
    <header className="hydro-submit-form-title"><h1>{problem.title} · 提交{answer ? '答案' : '代码'}</h1></header>
    {answer ? <label className="hydro-language-field">{archive ? 'ZIP 答案包' : '答案文件'}（最大 8 MiB）
      <input type="file" accept={archive ? '.zip,application/zip' : undefined} onChange={event => setAnswerFile(event.target.files?.[0])} />
    </label> : <label className="hydro-language-field">语言<select value={lang} disabled={loadingLanguages || !languages.length} onChange={e => setLang(e.target.value)}>
      {languages.map(id => <option key={id} value={id}>{enabledNames[id] || id}</option>)}
    </select></label>}
    {!archive && !answerFile ? <label className="hydro-code-field">{answer ? '文本答案' : '代码'}<CodeEditor value={code} onChange={setCode} language={answer ? '_' : lang} rows={25} placeholder={answer ? '输入题目要求的答案' : '粘贴或编写你的代码'} /></label> : null}
    {invalidFile ? <div role="alert" className="problem-error">请选择大于 0 字节且不超过 8 MiB 的答案文件。</div> : null}
    {!answer && languageError ? <div className="problem-error">{languageError}</div> : null}
    <div className="hydro-submit-page-actions"><button className="button" onClick={() => { setError(''); setConfirm({ lang: answer ? '_' : lang, code: answerFile ? '' : code, file: answerFile }); }} disabled={submitting || !canSubmit}><Send size={16} /> {submitting ? '提交中…' : '提交测评'}</button></div>
  </section></div>
    {confirm ? <SubmissionConfirmDialog title={confirm.lang === '_' ? '确认提交答案' : '确认提交代码'}
      description={confirm.file ? `将提交「${confirm.file.name}」进行测评。` : `将提交「${problem.title}」的${confirm.lang === '_' ? '答案' : `${enabledNames[confirm.lang] || confirm.lang} 代码`}进行测评。`}
      busy={submitting} error={error} onCancel={() => setConfirm(null)} onConfirm={() => void submit()} /> : null}
  </div>;
}
