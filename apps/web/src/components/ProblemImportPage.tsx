'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { ArrowRight, FileArchive, Upload } from 'lucide-react';
import { api } from './api';
import { ProblemAuthoringPage } from './ProblemAuthoringPage';
import styles from './ProblemImportPage.module.css';

type ImportResult = { count: number; problems: { id: string; pid: string; title: string }[] };

export function ProblemImportPage({ maxBytes }: { maxBytes: number }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ImportResult>();
  const limit = maxBytes / 1024 ** 2;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !file || file.size === 0 || file.size > maxBytes) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const body = new FormData();
      body.set('file', file);
      setResult(await api<ImportResult>('/api/problems/import', { method: 'POST', body, timeoutMs: 240000 }));
      if (input.current) input.current.value = '';
      setFile(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '题包导入失败');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <ProblemAuthoringPage title="导入 HydroOJ 题包" backLabel="返回题库" closingDisabled={busy} onClose={() => router.replace('/dashboard/problems')}>
    <div className={styles.layout}>
      <form onSubmit={submit} className={styles.panel} aria-busy={busy}>
        <label htmlFor="hydro-package"><FileArchive size={19} aria-hidden="true" />选择题包</label>
        <p id="hydro-package-format">HydroOJ 格式的 ZIP 文件，最大 {limit} MiB。
          <a href="/guide/《题目导入格式要求》.md" download="《题目导入格式要求》.md">下载《题目导入格式要求》</a>
        </p>
        <input id="hydro-package" aria-describedby="hydro-package-format" ref={input} type="file" accept=".zip,application/zip" disabled={busy}
          onChange={event => {
            const selected = event.currentTarget.files?.[0];
            setFile(selected);
            setResult(undefined);
            setError(selected && (!selected.size || selected.size > maxBytes) ? `请选择非空且不超过 ${limit} MiB 的题包。` : '');
          }} />
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <button type="submit" className="button" disabled={busy || !file?.size || file.size > maxBytes}><Upload size={16} aria-hidden="true" />{busy ? '正在导入…' : '导入题包'}</button>
      </form>
      {result && <section className={styles.panel} aria-labelledby="import-result">
        <h2 id="import-result" role="status">已导入 {result.count} 道题</h2>
        <ul>{result.problems.map(problem => <li key={problem.id}><Link href={'/dashboard/problems/' + encodeURIComponent(problem.id)}>
          <span>{problem.pid}</span>{problem.title}<ArrowRight size={15} aria-hidden="true" />
        </Link></li>)}</ul>
      </section>}
    </div>
  </ProblemAuthoringPage>;
}
