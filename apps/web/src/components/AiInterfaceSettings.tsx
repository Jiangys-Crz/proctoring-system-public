'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { AiGradingSettingsView } from '@/lib/ai-grading-settings';
import { api } from './api';
import styles from './SystemPageClient.module.css';

const endpoint = '/api/settings/ai-interface';

export function AiInterfaceSettings() {
  const [saved, setSaved] = useState<AiGradingSettingsView>();
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setNotice(undefined);
    void api<AiGradingSettingsView>(endpoint, { cache: 'no-store', signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setSaved(result); setBaseUrl(result.baseUrl); setModel(result.model);
    }).catch(error => {
      if (!controller.signal.aborted) setNotice({ failed: true, text: error instanceof Error ? error.message : '读取失败' });
    });
    return () => controller.abort();
  }, [reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !saved) return;
    const remove = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'remove';
    const body = remove ? { removeApiKey: true } : { baseUrl, model, ...(key ? { apiKey: key } : {}) };
    setBusy(true); setNotice(undefined);
    try {
      const result = await api<AiGradingSettingsView>(endpoint, { method: 'PUT', body: JSON.stringify(body) });
      setSaved(result); setKey('');
      if (!remove) { setBaseUrl(result.baseUrl); setModel(result.model); }
      setNotice({ text: remove ? '已移除 API Key' : 'AI 接口设置已保存' });
    } catch (error) {
      setNotice({ failed: true, text: error instanceof Error ? error.message : '保存失败' });
    } finally { setBusy(false); }
  }

  return <form className={styles.settingsForm} onSubmit={save}>
    {notice && <p className={styles.notice} role={notice.failed ? 'alert' : 'status'}>{notice.text}</p>}
    {saved ? <fieldset className={styles.fields} disabled={busy}>
      <p className="muted">人工评分使用此 OpenAI 兼容接口。调用时会向该服务发送待评题目、评分要求和作答内容。</p>
      <div className={styles.fieldGrid}>
        <label>API 基础地址<input type="url" placeholder="https://api.example.com/v1" required maxLength={2048} value={baseUrl} onChange={event => setBaseUrl(event.target.value)} /></label>
        <label>模型 ID<input required placeholder="服务商提供的模型名称" maxLength={255} value={model} onChange={event => setModel(event.target.value)} /></label>
      </div>
      <label>API Key<input type="password" maxLength={4096} autoComplete="new-password" value={key} onChange={event => setKey(event.target.value)}
        aria-describedby="ai-interface-key-help" placeholder={saved.hasApiKey ? '已配置，留空保留原密钥' : '输入 API Key'} /></label>
      <p id="ai-interface-key-help" className="muted">回环地址或内网 IP 上的自建服务可留空。外部服务使用 HTTPS，密钥仅在服务器保存。</p>
      <div className="toolbar">
        <button className="button" type="submit">{busy ? '保存中…' : '保存设置'}</button>
        {saved.hasApiKey && <button className="button secondary" type="submit" value="remove" formNoValidate>移除密钥</button>}
      </div>
    </fieldset> : notice?.failed ? <button className="button secondary" type="button" onClick={() => setReload(count => count + 1)}>重新读取</button>
      : <p className="muted" role="status">正在读取 AI 接口设置…</p>}
  </form>;
}
