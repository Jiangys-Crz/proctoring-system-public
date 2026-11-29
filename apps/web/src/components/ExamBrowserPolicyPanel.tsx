'use client';

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ExamBrowserPolicySchema, type ExamBrowserPolicy } from '@cwnupaa/proctor-shared';
import { api } from './api';

function lines(value: string) { return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean); }

export function ExamBrowserPolicyPanel({ examId }: { examId: string }) {
  const endpoint = `/api/exams/${examId}/browser-policy`;
  const [allow, setAllow] = useState('');
  const [block, setBlock] = useState('');
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<ExamBrowserPolicy>(endpoint, { signal: controller.signal }).then(policy => {
      if (controller.signal.aborted) return;
      setAllow(policy.allowedExternalUrls.join('\n'));
      setBlock(policy.blockedUrls.join('\n'));
      setReady(true);
    }).catch(error => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => controller.abort();
  }, [endpoint]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const policy = ExamBrowserPolicySchema.safeParse({ allowedExternalUrls: lines(allow), blockedUrls: lines(block) });
    if (!policy.success) {
      setMessage(policy.error.issues.map(issue => issue.message).join('。'));
      return;
    }
    setSaving(true);
    setMessage('');
    try {
      const saved = await api<ExamBrowserPolicy>(endpoint, { method: 'PATCH', body: JSON.stringify(policy.data) });
      setAllow(saved.allowedExternalUrls.join('\n'));
      setBlock(saved.blockedUrls.join('\n'));
      setMessage('已保存。在线客户端会在下次心跳时应用。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '浏览器规则保存失败');
    } finally { setSaving(false); }
  }

  return <section className="card">
    <h2>考试浏览器拦截</h2>
    <p className="muted">每行填写一个完整 HTTP 或 HTTPS 地址。路径以 /** 结尾时匹配整个目录。拦截规则优先。</p>
    <form className="form" onSubmit={save}>
      <label>允许查看的外部链接
        <textarea rows={5} value={allow} onChange={event => setAllow(event.target.value)} disabled={!ready || saving} placeholder="https://docs.example.org/contest/**" />
      </label>
      <label>拦截的链接
        <textarea rows={5} value={block} onChange={event => setBlock(event.target.value)} disabled={!ready || saving} />
      </label>
      <button className="button" type="submit" disabled={!ready || saving}>{saving ? '保存中…' : '保存浏览器规则'}</button>
      {message ? <p className="muted" role="status">{message}</p> : null}
    </form>
  </section>;
}
