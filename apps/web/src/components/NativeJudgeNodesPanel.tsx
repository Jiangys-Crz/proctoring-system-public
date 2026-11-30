'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, MAX_NATIVE_JUDGE_NODE_CONCURRENCY } from '@/lib/native-judge-limits';
import type { NativeJudgeHealth, nativeJudgeNodeStatus } from '@/lib/native-judge-node';
import { api } from './api';

const endpoint = '/api/settings/native-judge/nodes';

type JudgeNode = ReturnType<typeof nativeJudgeNodeStatus>;
type JudgeNodes = { nodes: JudgeNode[]; usingDefault: boolean; revision: string | null };
type NodeDraft = Omit<JudgeNode, 'concurrency'> & { concurrency: number | ''; secret?: string };
type Notice = { text: string; error?: boolean };

const healthLabel = { unknown: '未检查', ready: '判题机就绪', unavailable: '判题机不可用' };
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
    for (const node of drafts) {
      const url = address(node.baseUrl);
      const originalUrl = saved.nodes.find(item => item.id === node.id)?.baseUrl || '';
      const deploymentDefault = node.id === 'default' && sameAddress(node.baseUrl, originalUrl);
      if (!node.name.trim() || !url || url.username || url.password || url.search || url.hash
        || (url.protocol !== 'https:' && !(deploymentDefault && url.protocol === 'http:'))) {
        setNotice({ text: '请填写节点名称和有效的 HTTPS 地址，地址可包含路径。', error: true });
        return;
      }
      if (node.secret && !/^[A-Za-z0-9_-]{43,128}$/.test(node.secret)) {
        setNotice({ text: '共享密钥需要 43 至 128 个字母、数字、下划线或短横线。', error: true });
        return;
      }
      if (node.concurrency === '' || !Number.isInteger(node.concurrency)
        || node.concurrency < 1 || node.concurrency > MAX_NATIVE_JUDGE_NODE_CONCURRENCY) {
        setNotice({ text: `${node.name.trim()}的并发数量须为 1 至 ${MAX_NATIVE_JUDGE_NODE_CONCURRENCY} 的整数。`, error: true });
        return;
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
      setNotice({ text: '已保存判题机节点设置。后续派发使用更新后的配置。' });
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

  return <form className="form" onSubmit={save}>
    <p className="muted">在其他电脑启动判题容器后，填写该节点的 HTTPS 地址和对应的共享密钥，并设置它能同时处理的提交数量。
      实际派发还受节点容器上限和 Web 进程总并发上限约束。</p>
    {notice ? <p role={notice.error ? 'alert' : 'status'}>{notice.text}</p> : null}
    {loading ? <p role="status" className="muted">正在读取判题机节点…</p> : null}
    {!saved && !loading ? <div>
      <button type="button" className="button secondary" onClick={reload}><RefreshCw size={16} />重新读取</button>
    </div> : null}
    {saved?.usingDefault ? <p className="muted">当前使用部署时配置的默认判题机。</p> : null}
    {saved && !drafts.some(node => node.enabled) ? <p className="muted">当前配置没有启用的节点。</p> : null}
    {drafts.map((node, index) => {
      const previous = saved?.nodes.find(item => item.id === node.id);
      const urlChanged = !sameAddress(node.baseUrl, previous?.baseUrl || '');
      const savedCredentials = !urlChanged && Boolean(previous?.secretConfigured);
      const deploymentDefault = node.id === 'default' && Boolean(previous) && !urlChanged;
      const canCheck = Boolean(previous) && !urlChanged && !node.secret;
      const health = canCheck ? node.health : undefined;
      const containerLimit = health?.state === 'ready' ? health.maxConcurrency ?? DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY : undefined;
      const activeLimit = previous && containerLimit !== undefined ? (previous.enabled ? Math.min(previous.concurrency, containerLimit) : 0) : undefined;
      return <fieldset className="card form" key={node.id} disabled={busy}>
        <legend>{node.name.trim() || '新判题机'}</legend>
        <div className="grid two">
          <label>节点名称<input value={node.name} maxLength={80} required onChange={event => updateNode(node.id, { name: event.target.value })} /></label>
          <label>节点地址<input type="url" value={node.baseUrl} maxLength={512} required placeholder="https://judge.example.org" onChange={event => updateNode(node.id, { baseUrl: event.target.value })} /></label>
          <label>并发提交数<input type="number" min={1} max={MAX_NATIVE_JUDGE_NODE_CONCURRENCY}
            step={1} required value={node.concurrency} onChange={event => {
              const value = event.target.valueAsNumber;
              updateNode(node.id, { concurrency: Number.isNaN(value) ? '' : value });
            }} /></label>
          <label>共享密钥<input type="password" autoComplete="new-password" value={node.secret || ''}
            required={!savedCredentials && !deploymentDefault} minLength={43} maxLength={128}
            placeholder={savedCredentials ? '已配置，留空保留原密钥' : deploymentDefault ? '留空使用部署配置' : '与判题容器配置一致'}
            onChange={event => updateNode(node.id, { secret: event.target.value })} /></label>
          <label><span><input className="settings-switch" type="checkbox" role="switch" checked={node.enabled}
            onChange={event => updateNode(node.id, { enabled: event.target.checked })} /> 启用节点</span></label>
        </div>
        <div className="row-actions">
          <button type="button" className="button secondary" disabled={!canCheck} onClick={() => void check(node)}>
            <RefreshCw size={16} />{checking === node.id ? '检查中…' : '检查连接'}
          </button>
          <button type="button" className="button secondary" disabled={index === 0} onClick={() => moveNode(index, -1)}><ArrowUp size={16} />上移</button>
          <button type="button" className="button secondary" disabled={index === drafts.length - 1} onClick={() => moveNode(index, 1)}><ArrowDown size={16} />下移</button>
          <button type="button" className="button danger" onClick={() => { setDrafts(rows => rows.filter(item => item.id !== node.id)); setNotice(undefined); }}>
            <Trash2 size={16} />移除
          </button>
        </div>
        <div className="row-actions" role="status">
          <span className="management-badge" data-status={healthStyle[health?.state || 'unknown']}>{healthLabel[health?.state || 'unknown']}</span>
          {!canCheck ? <span className="muted">保存后可检查连接</span> : null}
          {activeLimit !== undefined ? <span className="muted">当前节点派发上限 {activeLimit} 份（容器上限 {containerLimit} 份）</span> : null}
          {health?.checkedAt ? <time className="muted" dateTime={health.checkedAt}>{new Date(health.checkedAt).toLocaleString('zh-CN')}</time> : null}
          {health?.message ? <span>{health.message}</span> : null}
        </div>
      </fieldset>;
    })}
    {saved ? <div className="row-actions">
      <button type="button" className="button secondary" disabled={busy} onClick={() => {
        const id = globalThis.crypto?.randomUUID?.() ?? `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        setDrafts(nodes => [...nodes, { id, name: '', baseUrl: '', enabled: true,
          concurrency: DEFAULT_NATIVE_JUDGE_NODE_CONCURRENCY, secretConfigured: false, health: { state: 'unknown' } }]);
        setNotice(undefined);
      }}><Plus size={16} />添加节点</button>
      <button type="submit" className="button" disabled={busy || !dirty}><Save size={16} />{saving ? '保存中…' : '保存判题机节点'}</button>
      <button type="button" className="button secondary" disabled={busy} onClick={reload}><RefreshCw size={16} />重新读取</button>
    </div> : null}
  </form>;
}
