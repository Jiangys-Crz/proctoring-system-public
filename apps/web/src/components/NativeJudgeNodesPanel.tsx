'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, MAX_NATIVE_JUDGE_NODE_CONCURRENCY } from '@/lib/native-judge-limits';
import type { NativeJudgeHealth, nativeJudgeNodeStatus } from '@/lib/native-judge-node';
import { api } from './api';
import styles from './NativeJudgeNodesPanel.module.css';

const endpoint = '/api/settings/native-judge/nodes';

type JudgeNode = ReturnType<typeof nativeJudgeNodeStatus>;
type JudgeNodes = { nodes: JudgeNode[]; usingDefault: boolean; revision: string | null };
type NodeDraft = Omit<JudgeNode, 'concurrency'> & { concurrency: number | ''; secret?: string };
type Notice = { text: string; error?: boolean };

const healthLabel = { unknown: '未检查', ready: '就绪', unavailable: '不可用' };
const healthStyle = { unknown: 'info', ready: 'ongoing', unavailable: 'ended' };

function saveFields({ id, name, baseUrl, enabled, concurrency, secret }: NodeDraft) {
  return { id, name: name.trim(), baseUrl: baseUrl.trim(), enabled, concurrency, ...(secret ? { secret } : {}) };
}

function address(value: string) {
  try { return new URL(value.trim()); } catch { return null; }
}

function sameAddress(left: string, right: string) {
  const first = address(left);
  const second = address(right);
  return Boolean(first && second && first.href.replace(/\/+$/, '') === second.href.replace(/\/+$/, ''));
}

function showInvalidField(input: HTMLInputElement, message?: string) {
  const editor = input.closest('details');
  if (editor) editor.open = true;
  input.focus();
  if (message) input.setCustomValidity(message);
  input.reportValidity();
  input.setCustomValidity('');
}

export function NativeJudgeNodesPanel() {
  const [saved, setSaved] = useState<JudgeNodes>();
  const [drafts, setDrafts] = useState<NodeDraft[]>([]);
  const [notice, setNotice] = useState<Notice>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api<JudgeNodes>(endpoint, { cache: 'no-store', signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setSaved(result);
      setDrafts(result.nodes);
    }).catch(error => {
      if (!controller.signal.aborted) setNotice({ text: error.message, error: true });
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [loadAttempt]);

  const busy = loading || saving || Boolean(checking);
  const dirty = Boolean(saved) && JSON.stringify(drafts.map(saveFields)) !== JSON.stringify(saved?.nodes.map(saveFields));

  function reload() {
    setLoading(true);
    setNotice(undefined);
    setLoadAttempt(value => value + 1);
  }

  function updateNode(id: string, values: Partial<NodeDraft>) {
    setDrafts(nodes => nodes.map(node => node.id === id ? { ...node, ...values } : node));
    setNotice(undefined);
  }

  function moveNode(index: number, offset: number) {
    setDrafts(nodes => {
      const next = [...nodes];
      const [item] = next.splice(index, 1);
      next.splice(index + offset, 0, item);
      return next;
    });
    setNotice(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!saved || busy || !dirty) return;
    setNotice(undefined);
    const form = event.currentTarget;
    const invalid = form.querySelector<HTMLInputElement>('input:invalid');
    if (invalid) {
      showInvalidField(invalid);
      return;
    }
    const addresses = new Set<string>();
    for (const node of drafts) {
      const url = address(node.baseUrl);
      const originalUrl = saved.nodes.find(item => item.id === node.id)?.baseUrl || '';
      const deploymentDefault = node.id === 'default' && sameAddress(node.baseUrl, originalUrl);
      function rejectField(field: string, message: string) {
        const input = form.elements.namedItem(node.id + ':' + field);
        if (input instanceof HTMLInputElement) showInvalidField(input, message);
        setNotice({ text: message, error: true });
      }
      if (!node.name.trim()) return rejectField('name', '请填写节点名称。');
      if (!url || url.username || url.password || /[\\\s?#]/.test(node.baseUrl.trim())
        || (url.protocol !== 'https:' && !(deploymentDefault && url.protocol === 'http:'))) {
        return rejectField('baseUrl', '请填写有效的 HTTPS 地址，地址可包含路径。');
      }
      const normalized = url.href.replace(/\/+$/, '');
      if (addresses.has(normalized)) return rejectField('baseUrl', '判题节点地址重复。');
      addresses.add(normalized);
      if (node.secret && !/^[A-Za-z0-9_-]{43,128}$/.test(node.secret)) {
        return rejectField('secret', '共享密钥需要 43 至 128 个字母、数字、下划线或短横线。');
      }
    }
    setSaving(true);
    try {
      const result = await api<JudgeNodes>(endpoint, {
        method: 'PUT',
        body: JSON.stringify({ revision: saved.revision, nodes: drafts.map(saveFields) }),
      });
      setSaved(result);
      setDrafts(result.nodes);
      setNotice({ text: '节点配置已保存。' });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '判题机节点保存失败', error: true });
    } finally { setSaving(false); }
  }

  async function check(node: Pick<JudgeNode, 'id'>) {
    if (busy) return;
    setChecking(node.id);
    setNotice(undefined);
    try {
      const result = await api<{ id: string; health: NativeJudgeHealth }>(`${endpoint}/check`, {
        method: 'POST', body: JSON.stringify({ id: node.id }),
      });
      const apply = <T extends Pick<JudgeNode, 'id' | 'health'>>(item: T) => item.id === result.id ? { ...item, health: result.health } : item;
      setSaved(current => current && { ...current, nodes: current.nodes.map(apply) });
      setDrafts(rows => rows.map(apply));
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '无法检查判题机', error: true });
    } finally { setChecking(''); }
  }

  function addNode() {
    const id = globalThis.crypto?.randomUUID?.() ?? `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    setDrafts(nodes => [...nodes, { id, name: '', baseUrl: '', enabled: true,
      concurrency: DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, secretConfigured: false, health: { state: 'unknown' } }]);
    setNotice(undefined);
  }

  return <form className={styles.panel} onSubmit={save} noValidate>
    {saved && <div className={styles.toolbar}>
      <p className={styles.count}>{drafts.length} 个节点 · {drafts.filter(node => node.enabled).length} 个启用{dirty && ' · 有未保存的更改'}</p>
      <div className={styles.tools}>
        <button type="button" className="button secondary" disabled={busy} onClick={reload} title="重新读取节点" aria-label="重新读取节点"><RefreshCw size={16} /></button>
        <button type="button" className="button secondary" disabled={busy} onClick={addNode}><Plus size={16} />添加</button>
        <button type="submit" className="button" disabled={busy || !dirty}><Save size={16} />{saving ? '保存中…' : '保存'}</button>
      </div>
    </div>}
    {notice && <p className={notice.error ? styles.error : styles.notice} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    {loading && <p role="status" className={styles.count}>正在读取判题机…</p>}
    {!saved && !loading && <div><button type="button" className="button secondary" onClick={reload}><RefreshCw size={16} />重新读取</button></div>}
    {saved && !drafts.length && <p className={styles.empty}>暂无判题机</p>}
    <div className={styles.grid}>
      {drafts.map((node, index) => {
        const previous = saved?.nodes.find(item => item.id === node.id);
        const urlChanged = !sameAddress(node.baseUrl, previous?.baseUrl || '');
        const savedCredentials = !urlChanged && Boolean(previous?.secretConfigured);
        const deploymentDefault = node.id === 'default' && Boolean(previous) && !urlChanged;
        const canCheck = Boolean(previous) && !urlChanged && !node.secret;
        const health = canCheck ? node.health : undefined;
        const containerLimit = health?.state === 'ready' ? health.maxConcurrency ?? DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY : undefined;
        const activeLimit = previous && containerLimit !== undefined ? (previous.enabled ? Math.min(previous.concurrency, containerLimit) : 0) : undefined;
        const name = node.name.trim() || '新判题机';
        return <fieldset className={styles.card} key={node.id} disabled={busy} aria-label={name}>
          <div className={styles.header}>
            <h3 title={name}>{name}</h3>
            <span className="management-badge" role="status" data-status={healthStyle[health?.state || 'unknown']}>
              {checking === node.id ? '检查中…' : !canCheck ? '待保存' : healthLabel[health?.state || 'unknown']}
            </span>
          </div>
          {node.baseUrl && <code className={styles.address} title={node.baseUrl}>{node.baseUrl}</code>}
          <p className={styles.meta}>
            {saved?.usingDefault && node.id === 'default' && <span>部署默认</span>}
            <span>配置并发 {node.concurrency || '—'}</span>
            {activeLimit !== undefined && <span>派发上限 {activeLimit}</span>}
          </p>
          {health?.message && <p className={health.state === 'unavailable' ? styles.error : styles.notice} role="status">{health.message}</p>}
          <div className={styles.actions}>
            <label className={styles.toggle}>
              <input className="settings-switch" type="checkbox" role="switch" checked={node.enabled} aria-label={`启用${name}`}
                onChange={event => updateNode(node.id, { enabled: event.target.checked })} />启用
            </label>
            <button type="button" className={styles.check} disabled={!canCheck} onClick={() => void check(node)}
              title={canCheck ? '检查连接' : '保存节点配置后可检查连接'}><RefreshCw size={14} />检查连接</button>
            <button type="button" className={styles.iconButton} disabled={index === 0} onClick={() => moveNode(index, -1)} aria-label={`上移${name}`} title="上移"><ArrowUp size={15} /></button>
            <button type="button" className={styles.iconButton} disabled={index === drafts.length - 1} onClick={() => moveNode(index, 1)} aria-label={`下移${name}`} title="下移"><ArrowDown size={15} /></button>
            <button type="button" className={styles.remove} aria-label={`移除${name}`} title="移除"
              onClick={() => { setDrafts(rows => rows.filter(item => item.id !== node.id)); setNotice(undefined); }}><Trash2 size={15} /></button>
          </div>
          <details className={styles.editor} open={!previous}>
            <summary>节点配置</summary>
            <div className={styles.fields}>
              <label>名称<input name={node.id + ':name'} autoFocus={!previous} value={node.name} maxLength={80} required onChange={event => updateNode(node.id, { name: event.target.value })} /></label>
              <label>地址<input name={node.id + ':baseUrl'} type="url" value={node.baseUrl} maxLength={512} required placeholder="https://judge.example.org" onChange={event => updateNode(node.id, { baseUrl: event.target.value })} /></label>
              <label>并发提交数<input type="number" min={1} max={MAX_NATIVE_JUDGE_NODE_CONCURRENCY} step={1} required value={node.concurrency}
                onChange={event => { const value = event.target.valueAsNumber; updateNode(node.id, { concurrency: Number.isNaN(value) ? '' : value }); }} /></label>
              <label>共享密钥<input name={node.id + ':secret'} type="password" autoComplete="new-password" value={node.secret || ''} required={!savedCredentials && !deploymentDefault} minLength={43} maxLength={128}
                placeholder={savedCredentials ? '留空保留原密钥' : deploymentDefault ? '留空使用部署配置' : '输入节点密钥'} onChange={event => updateNode(node.id, { secret: event.target.value })} /></label>
              {containerLimit !== undefined && <span className={styles.count}>容器并发上限 {containerLimit}</span>}
              {health?.checkedAt && <span className={styles.count}>上次检查 <time dateTime={health.checkedAt}>{new Date(health.checkedAt).toLocaleString('zh-CN')}</time></span>}
            </div>
          </details>
        </fieldset>;
      })}
    </div>
  </form>;
}
