'use client';

import { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound, Pencil, Plus, Trash2, X } from 'lucide-react';
import { api } from './api';
import styles from './LiveApiKeysPanel.module.css';

type LiveKey = { id: string; name: string; keyPrefix: string; enabled: boolean; createdAt: string; copyable?: boolean };
type Editor = { mode: 'create' } | { mode: 'rename'; key: LiveKey } | { mode: 'secret'; secret: string; name: string };
type Notice = { text: string; error?: boolean };
const endpoint = '/api/settings/live-api-keys';

function Feedback({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  return <p className={notice.error ? styles.error : styles.notice} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>;
}

export function LiveApiKeysPanel() {
  const [keys, setKeys] = useState<LiveKey[] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<LiveKey[]>(endpoint, { cache: 'no-store', signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setKeys(value); })
      .catch(error => { if (!controller.signal.aborted) setNotice({ text: error.message, error: true }); });
    return () => controller.abort();
  }, [loadAttempt]);

  async function mutate(work: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    try { await work(); }
    catch (error) { setNotice({ text: error instanceof Error ? error.message : '操作失败', error: true }); }
    finally { setBusy(false); }
  }

  function openEditor(next: Editor) {
    setNotice(null);
    setEditor(next);
  }

  function create(name: string, enabled: boolean) {
    return mutate(async () => {
      const { apiKey, ...record } = await api<LiveKey & { apiKey: string }>(endpoint, { method: 'POST', body: JSON.stringify({ name, enabled }) });
      setKeys(previous => [record, ...(previous ?? [])]);
      setEditor({ mode: 'secret', secret: apiKey, name: record.name });
      setNotice({ text: '密钥已生成，请复制并保存。' });
    });
  }

  function update(id: string, data: { name?: string; enabled?: boolean }) {
    return mutate(async () => {
      const saved = await api<LiveKey>(endpoint, { method: 'PATCH', body: JSON.stringify({ id, ...data }) });
      setKeys(previous => previous?.map(key => key.id === id ? { ...key, ...saved } : key) ?? null);
      setEditor(null);
      setNotice({ text: '已保存密钥设置。' });
    });
  }

  function remove(key: LiveKey) {
    if (!window.confirm(`删除「${key.name}」后，使用此密钥的直播连接将失去访问权限。确定删除？`)) return;
    void mutate(async () => {
      await api(endpoint, { method: 'DELETE', body: JSON.stringify({ id: key.id }) });
      setKeys(previous => previous?.filter(value => value.id !== key.id) ?? null);
      setNotice({ text: '密钥已删除。' });
    });
  }

  function copyKey(key: LiveKey) {
    return mutate(async () => {
      const { apiKey } = await api<{ apiKey: string }>(`${endpoint}/reveal`, { method: 'POST', body: JSON.stringify({ id: key.id }) });
      await copySecret(apiKey, key.name);
    });
  }

  async function copySecret(secret: string, name: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setNotice({ text: '已复制 API Key。' });
    } catch {
      setEditor({ mode: 'secret', secret, name });
      setNotice({ text: '无法写入剪贴板，请选中密钥手动复制。', error: true });
    }
  }

  return <div className={styles.panel}>
    <header className={styles.toolbar}>
      <div>
        <h2>直播 API Key 管理</h2>
        <p>{keys ? `共 ${keys.length} 个密钥 · ` : ''}全考试通用</p>
      </div>
      <button type="button" className="button" aria-haspopup="dialog" disabled={busy || !keys} onClick={() => openEditor({ mode: 'create' })}><Plus size={16} />添加</button>
    </header>

    {!editor && <Feedback notice={notice} />}
    {keys?.length ? <ul className={styles.grid}>
      {keys.map(key => <li key={key.id} className={styles.card}>
        <div className={styles.cardTop}>
          <span className={styles.keyIcon} aria-hidden="true"><KeyRound size={18} /></span>
          <button type="button" className={styles.switch} role="switch" aria-checked={key.enabled} aria-label={`启用 ${key.name}`} disabled={busy} onClick={() => void update(key.id, { enabled: !key.enabled })}>
            <span aria-hidden="true" />{key.enabled ? '已启用' : '已停用'}
          </button>
        </div>
        <h3>{key.name}</h3>
        <code className={styles.prefix}>{key.keyPrefix}…</code>
        <small className={styles.date}>创建于 <time dateTime={key.createdAt}>{new Date(key.createdAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</time></small>
        <div className={styles.cardActions}>
          {key.copyable ? <button type="button" className={styles.copy} disabled={busy} onClick={() => void copyKey(key)}><Copy size={14} />复制密钥</button> : <span className={styles.legacy}>旧版密钥</span>}
          <button type="button" className={styles.action} disabled={busy} aria-label={`重命名 ${key.name}`} title="重命名" onClick={() => openEditor({ mode: 'rename', key })}><Pencil size={15} /></button>
          <button type="button" className={`${styles.action} ${styles.danger}`} disabled={busy} aria-label={`删除 ${key.name}`} title="删除密钥" onClick={() => remove(key)}><Trash2 size={15} /></button>
        </div>
      </li>)}
    </ul> : <div className={styles.empty}>
      <KeyRound size={24} aria-hidden="true" />
      <p>{keys ? '尚未添加直播 API Key' : notice?.error ? '密钥列表加载失败' : '正在加载密钥…'}</p>
      {!keys && notice?.error && <button type="button" className="button secondary" onClick={() => { setNotice(null); setLoadAttempt(value => value + 1); }}>重新加载</button>}
    </div>}

    {editor && <KeyDialog editor={editor} busy={busy} notice={notice}
      onClose={() => { setEditor(null); setNotice(null); }}
      onSave={(name, enabled) => editor.mode === 'rename' ? update(editor.key.id, { name }) : create(name, enabled)}
      onCopy={copySecret} />}
  </div>;
}

function KeyDialog({ editor, busy, notice, onClose, onSave, onCopy }: {
  editor: Editor;
  busy: boolean;
  notice: Notice | null;
  onClose: () => void;
  onSave: (name: string, enabled: boolean) => Promise<void>;
  onCopy: (secret: string, name: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(editor.mode === 'rename' ? editor.key.name : '');
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    input.current?.focus();
    if (editor.mode === 'secret') input.current?.select();
  }, [editor.mode]);

  return <dialog ref={dialog} className={`nova-dialog ${styles.dialog}`} aria-labelledby="live-key-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="nova-dialog-header">
      <h2 id="live-key-dialog-title">{editor.mode === 'secret' ? '复制直播 API Key' : editor.mode === 'rename' ? '重命名密钥' : '添加直播 API Key'}</h2>
      <button type="button" className="nova-dialog-close" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button>
    </header>
    <form onSubmit={event => {
      event.preventDefault();
      if (editor.mode !== 'secret' && name.trim() && !busy) void onSave(name.trim(), enabled);
    }}>
      <div className={`nova-dialog-body ${styles.fields}`}>
        {editor.mode === 'secret' ? <label className={styles.field}>{editor.name}
          <input ref={input} className={styles.secret} aria-label="完整 API Key" value={editor.secret} readOnly autoComplete="off" spellCheck={false} onFocus={event => event.target.select()} />
        </label> : <>
          <label className={styles.field}>API Key 名称
            <input ref={input} required autoComplete="off" value={name} disabled={busy} maxLength={100} onChange={event => setName(event.target.value)} placeholder="例如：比赛直播平台" />
          </label>
          {editor.mode === 'create' && <label className={styles.checkbox}><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />生成后启用</label>}
        </>}
        <Feedback notice={notice} />
      </div>
      <footer className="nova-dialog-footer">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>{editor.mode === 'secret' ? '完成' : '取消'}</button>
        {editor.mode === 'secret' ?
          <button type="button" className="button" disabled={busy} onClick={() => void onCopy(editor.secret, editor.name)}><Copy size={16} />复制密钥</button> :
          <button type="submit" className="button" disabled={busy || !name.trim() || (editor.mode === 'rename' && name.trim() === editor.key.name)}>
            {busy ? '保存中…' : editor.mode === 'rename' ? '保存名称' : '生成密钥'}
          </button>}
      </footer>
    </form>
  </dialog>;
}
