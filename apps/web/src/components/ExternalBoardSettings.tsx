'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw, Save } from 'lucide-react';
import { api } from './api';
import styles from './ExternalBoardSettings.module.css';

type Config = { baseUrl: string; eventId: string; appKey: string; intervalSeconds: string };
type PushLog = { id: string; createdAt: string; status: 'SUCCESS' | 'ERROR' | 'INFO'; message: string; problemCount: number; submissionCount: number; durationMs: number; baseUrl: string | null; eventId: string | null };
type State = Omit<Config, 'intervalSeconds'> & { intervalSeconds: number; enabled: boolean; lastSuccessAt?: string | null; lastError?: string | null; scanUntil?: string | null; nextAttemptAt?: string | null; logs: PushLog[] };
const draftOf = (state: State): Config => ({ baseUrl: state.baseUrl, eventId: state.eventId, appKey: state.appKey, intervalSeconds: String(state.intervalSeconds) });
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });

export function ExternalBoardSettings({ examId, hydroBrowser = false }: { examId: string; hydroBrowser?: boolean }) {
  const [state, setState] = useState<State | null>(null);
  const [config, setConfig] = useState<Config>({ baseUrl: 'www.example.org', eventId: '', appKey: '', intervalSeconds: '10' });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const dirty = useRef(false), saving = useRef(false), revision = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const endpoint = `/api/exams/${examId}/external-board`;

  useEffect(() => {
    const controller = new AbortController();
    let fetching = false;
    let validator: string | null = null;
    const load = async () => {
      if (fetching || saving.current || document.hidden) return;
      fetching = true;
      const version = revision.current;
      const request = new AbortController();
      const abort = () => request.abort();
      controller.signal.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(abort, 20_000);
      try {
        const response = await fetch(endpoint, { cache: 'no-store',
          signal: request.signal,
          ...(validator && { headers: { 'if-none-match': validator } }),
        });
        if (response.status === 304) return;
        const result = await response.json().catch(() => null) as { ok: true; data: State } | { ok: false; message?: string } | null;
        if (controller.signal.aborted || version !== revision.current) return;
        if (!response.ok || !result?.ok) throw new Error(result?.ok === false ? result.message || '外榜配置加载失败' : '外榜配置加载失败');
        const next = result.data;
        validator = response.headers.get('etag');
        setState(next);
        setMessage('');
        if (!dirty.current) setConfig(draftOf(next));
        setLoading(false);
      } catch (cause) {
        if (!controller.signal.aborted && version === revision.current) { setError(cause instanceof Error ? cause.message : '外榜配置加载失败'); setLoading(false); }
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', abort);
        fetching = false;
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 5_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [endpoint, reload]);

  function edit(patch: Partial<Config>) {
    dirty.current = true;
    setConfig(current => ({ ...current, ...patch }));
    setMessage('');
  }

  async function save(enabled?: boolean) {
    if (saving.current || !state) return;
    // A stop request always uses the saved settings, even if a draft is incomplete.
    if (enabled !== false && !form.current?.reportValidity()) return;
    const input = enabled === false ? { externalBoardEnabled: false } : {
      ...(enabled === undefined ? {} : { externalBoardEnabled: enabled }),
      externalBoardBaseUrl: config.baseUrl || null, externalBoardEventId: config.eventId || null, externalBoardApiKey: config.appKey || null,
      externalBoardIntervalSeconds: Number(config.intervalSeconds),
    };
    saving.current = true; revision.current += 1; setBusy(true); setError(''); setMessage('');
    try {
      const next = await api<State>(endpoint, { method: 'PATCH', body: JSON.stringify(input) });
      setState(next);
      if (enabled !== false) {
        dirty.current = false;
        setConfig(draftOf(next));
      }
      setMessage(enabled === false ? '推送已关闭' : enabled === true ? '推送已开启，正在开始同步' : '外榜配置已保存并生效');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '外榜配置保存失败'); }
    finally { saving.current = false; setBusy(false); }
  }

  return <section className="card grid exam-settings-card">
    <div className="table-toolbar"><div><h2 style={{ margin: 0 }}>外榜推送</h2><p className="muted">比赛进行中也可调整。开关立即生效，配置在这里独立保存。</p></div><button className="button secondary" disabled={busy} onClick={() => { setError(''); setReload(value => value + 1); }}><RefreshCw size={17} />刷新状态</button></div>
    {hydroBrowser ? <p className="muted">从对应 HydroOJ 浏览器比赛读取题目和监考名单内的提交，重判后自动更新。读取使用本场考试的 HydroOJ 监考插件 API-Key，下方填写官网的推送密钥。官网比赛账号须与监考考号一致，封榜规则请在官网比赛中配置。</p> : null}
    {error ? <div className="exam-editor-error" role="alert">{error}</div> : null}
    <form ref={form} className="form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={loading || busy || !state} style={{ border: 0, padding: 0, margin: 0 }} className="form">
        <div className={styles.switchRow}>
          <strong>自动推送外榜</strong>
          <div className={styles.switchControl}><span>{busy ? '处理中…' : state?.enabled ? '已开启' : '已关闭'}</span><button type="button" className={styles.switchButton} role="switch" aria-label="外榜推送开关" aria-checked={state?.enabled ?? false} aria-busy={busy} onClick={() => { void save(!state?.enabled); }}><span className={styles.switchThumb} /></button></div>
        </div>
        <label>CWNUPAA 官网域名<input maxLength={512} placeholder="www.example.org（默认）" value={config.baseUrl} onChange={event => edit({ baseUrl: event.target.value })} /></label>
        <label>CWNUPAA 官网赛事 ID<input inputMode="numeric" maxLength={19} required pattern="[1-9][0-9]*" placeholder="必须填写官网比赛 ID" value={config.eventId} onChange={event => edit({ eventId: event.target.value })} /></label>
        <label>推送密钥 <span className="muted">（可选）</span><input type="password" autoComplete="new-password" maxLength={2000} placeholder="留空使用 CWNUPAA 外部登录密钥" value={config.appKey} onChange={event => edit({ appKey: event.target.value })} /></label>
        <label>推送间隔（秒）<input type="number" min={1} max={86400} step={1} required value={config.intervalSeconds} onChange={event => edit({ intervalSeconds: event.target.value })} /></label>
        <div><button type="submit" className="button">{busy ? <LoaderCircle size={17} className="spin" /> : <Save size={17} />}{busy ? '处理中…' : '保存外榜配置'}</button></div>
      </fieldset>
    </form>
    <div className="muted" role="status">{loading ? '正在加载外榜配置…' : message || (!state?.enabled ? '推送已关闭' : state.lastError ? `推送失败：${state.lastError}` : state.scanUntil ? '正在同步比赛记录…' : state.lastSuccessAt ? `最近同步：${time(state.lastSuccessAt)}` : '等待同步比赛记录')}{state?.enabled && state.nextAttemptAt ? <span> · 下次推送：{time(state.nextAttemptAt)}（间隔 {state.intervalSeconds} 秒）</span> : null}</div>
    <section className={styles.logs} aria-label="推送日志">
      <div className={styles.logHeading}><h3>推送日志</h3></div>
      <div className={styles.logScroll}><table className="table"><thead><tr><th>时间</th><th>结果</th><th>说明</th><th>题目</th><th>提交</th><th>耗时</th></tr></thead><tbody>
        {state?.logs.map(log => <tr key={log.id}><td className={styles.logTime}>{time(log.createdAt)}</td><td><span className={`${styles.badge} ${styles[log.status]}`}>{log.status === 'SUCCESS' ? '成功' : log.status === 'ERROR' ? '失败' : '操作'}</span></td><td className={styles.logMessage}><span>{log.message}</span><small className="muted">{log.baseUrl}{log.eventId ? ` · 比赛 ID ${log.eventId}` : ''}</small></td><td>{log.problemCount}</td><td>{log.submissionCount}</td><td>{log.status === 'INFO' ? '—' : `${log.durationMs} ms`}</td></tr>)}
        {!state?.logs.length ? <tr><td colSpan={6} className="muted">{loading ? '正在加载日志…' : '暂无推送日志，开启推送后将在这里显示结果。'}</td></tr> : null}
      </tbody></table></div>
    </section>
  </section>;
}
