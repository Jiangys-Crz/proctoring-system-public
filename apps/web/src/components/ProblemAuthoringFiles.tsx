'use client';

import { Download, File, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { AUTHORING_LIMITS } from '@/lib/problem-authoring';
import styles from './ProblemCreateDialog.module.css';

export type AuthoringFileScope = 'testdata' | 'public';
type FileName = { scope: AuthoringFileScope; name: string };
export type AuthoringFile = FileName & { size: number; downloadUrl: string };
type PendingFile = FileName & { file: globalThis.File };
type Rename = FileName & { newName: string };
export type ManualTestCase = { input: string; output: string };
export type AuthoringFileChanges = { added: PendingFile[]; removed: FileName[]; renamed: Rename[]; manualCases: ManualTestCase[] };
export const emptyAuthoringFileChanges: AuthoringFileChanges = { added: [], removed: [], renamed: [], manualCases: [] };
const identity = ({ scope, name }: FileName) => scope + ':' + name;
const isConfig = ({ scope, name }: FileName) => scope === 'testdata' && /^config\.(?:ya?ml|ini)$/i.test(name);
const fileSize = (bytes: number) => bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
const textEncoder = new TextEncoder();

export function hasAuthoringFileChanges(files: AuthoringFileChanges) {
  return Boolean(files.added.length || files.removed.length || files.renamed.length || files.manualCases.length);
}

export function hasTestdataZip(files: AuthoringFileChanges) {
  return files.added.some(file => file.scope === 'testdata' && /\.zip$/i.test(file.name));
}

export function authoringRequest(payload: Record<string, unknown>, changes: AuthoringFileChanges, configYaml?: string) {
  const { added, removed, renamed, manualCases } = changes;
  const judge = configYaml !== undefined || removed.length || renamed.length || manualCases.length ? {
    configYaml,
    removeFiles: removed.length ? removed : undefined,
    renameFiles: renamed.length ? renamed : undefined,
    manualCases: manualCases.length ? manualCases : undefined,
  } : undefined;
  const content = JSON.stringify({ ...payload, judge });
  if (!added.length) return content;
  const data = new FormData();
  data.append('payload', content);
  for (const { scope, name, file } of added) data.append(identity({ scope, name }), file);
  return data;
}

type VisibleFile = FileName & { size: number; original?: AuthoringFile; file?: Blob };
export function authoringVisibleFiles(files: readonly AuthoringFile[], changes: AuthoringFileChanges) {
  const rows = new Map<string, VisibleFile>();
  const deleted = new Set(changes.removed.map(identity));
  const renames = new Map(changes.renamed.map(item => [identity(item), item.newName]));
  for (const original of files) {
    const key = identity(original);
    if (deleted.has(key)) continue;
    const row = { name: renames.get(key) ?? original.name, scope: original.scope, size: original.size, original };
    rows.set(identity(row), row);
  }
  for (const added of changes.added) {
    const key = identity(added);
    rows.set(key, { ...added, size: added.file.size, original: rows.get(key)?.original });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function validFilename(scope: AuthoringFileScope, name: string) {
  return name.length > 0 && new TextEncoder().encode(name).byteLength <= 255 && !/[\\:\u0000-\u001f\u007f]/.test(name)
    && (scope === 'testdata' || !name.includes('/')) && name.split('/').every(part => part && part !== '.' && part !== '..'
      && (scope === 'public' || !part.includes('..') && !['etags', 'lastUsage'].includes(part)));
}

function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const element = document.createElement('a');
  element.href = url;
  element.download = name;
  element.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function asFileName({ scope, name }: FileName) {
  return { scope, name };
}

export function ProblemAuthoringFiles({ files, changes, configYaml, onChange, onAddManualCase, disabled }: {
  files: readonly AuthoringFile[]; changes: AuthoringFileChanges;
  configYaml?: string;
  onChange: (changes: AuthoringFileChanges) => void; onAddManualCase?: () => void; disabled?: boolean;
}) {
  const [scope, setScope] = useState<AuthoringFileScope>('testdata');
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const visible = authoringVisibleFiles(files, changes);
  const scoped = visible.filter(file => file.scope === scope);
  if (scope === 'testdata' && configYaml) {
    const file = new Blob([configYaml], { type: 'text/yaml; charset=utf-8' });
    scoped.unshift({ scope, name: 'config.yaml', size: file.size, file });
  }
  const selectedRows = scoped.filter(file => selected.includes(file.name));
  const removable = scoped.filter(file => !isConfig(file));

  function upload(incoming: globalThis.File[]) {
    setError('');
    const additions = incoming.map(file => ({ scope, name: file.name, file }));
    const invalid = additions.find(file => !validFilename(scope, file.name) || isConfig(file) || file.file.size > 32 * 1024 ** 2);
    if (invalid) {
      setError(isConfig(invalid) ? '请在评测设置中编辑 config.yaml' : `文件名称无效或大小超过 32 MiB：${invalid.name}`);
      return;
    }
    if (new Set(additions.map(identity)).size !== additions.length) { setError('所选文件中存在重名'); return; }
    const names = new Set(additions.map(identity));
    if (scoped.some(row => names.has(identity(row))) && !window.confirm('所选文件包含同名文件，确认替换？')) return;
    const added = [...changes.added.filter(file => !names.has(identity(file))), ...additions];
    const next = { ...changes, added };
    const merged = authoringVisibleFiles(files, next);
    if (merged.length >= 1500) { setError('题目最多支持 1500 个文件，含评测配置'); return; }
    if (merged.reduce((size, file) => size + file.size, 0) > 48 * 1024 ** 2) {
      setError('题目文件合计不能超过 48 MiB'); return;
    }
    onChange(next);
  }

  function remove(rows: VisibleFile[]) {
    if (!rows.length || !window.confirm(`确认删除 ${rows.length} 个文件？保存题目后生效。`)) return;
    const keys = new Set(rows.map(identity));
    const originals = rows.flatMap(row => row.original ? [asFileName(row.original)] : []);
    const originalKeys = new Set(originals.map(identity));
    onChange({
      ...changes,
      added: changes.added.filter(item => !keys.has(identity(item))),
      removed: [...changes.removed, ...originals],
      renamed: changes.renamed.filter(item => !originalKeys.has(identity(item))),
    });
    setSelected(current => current.filter(name => !rows.some(row => row.name === name)));
    setRenaming(null);
    setError('');
  }

  function rename(row: VisibleFile, name: string) {
    setError('');
    if (name === row.name) { setRenaming(null); return; }
    const target = { scope: row.scope, name };
    if (!validFilename(scope, name) || isConfig(target)) { setError('文件名无效，config.yaml 由评测设置维护'); return; }
    if (visible.some(file => identity(file) === identity(target)) || changes.removed.some(file => identity(file) === identity(target))) {
      setError('该文件名已被使用，或与待删除文件重名'); return;
    }
    const renamed = changes.renamed.filter(item => !row.original || identity(item) !== identity(row.original));
    if (row.original && name !== row.original.name) renamed.push({ ...asFileName(row.original), newName: name });
    onChange({
      ...changes, renamed, added: changes.added.map(item => identity(item) === identity(row) ? { ...item, name } : item),
    });
    setSelected(current => current.map(value => value === row.name ? name : value));
    setRenaming(null);
  }

  async function download(rows: VisibleFile[]) {
    if (!rows.length || downloading) return;
    setError('');
    setDownloading(true);
    try {
      function read(row: VisibleFile) {
        if (row.file) return Promise.resolve(row.file);
        if (!row.original) throw new Error('文件尚未保存');
        return fetch(row.original.downloadUrl).then(response => {
          if (!response.ok) throw new Error(`无法下载 ${row.name}`);
          return response.blob();
        });
      }
      if (rows.length === 1) { saveFile(await read(rows[0]), rows[0].name.split('/').at(-1)!); return; }
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      for (let offset = 0; offset < rows.length; offset += 4) {
        await Promise.all(rows.slice(offset, offset + 4).map(async row => { zip.file(row.name, await read(row)); }));
      }
      saveFile(await zip.generateAsync({ type: 'blob' }), scope === 'testdata' ? 'testdata.zip' : 'attachments.zip');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '下载失败'); }
    finally { setDownloading(false); }
  }

  return <section id="problem-files" tabIndex={-1} className={styles.manageSection} aria-label="文件管理">
    <div className={styles.itemHeader}><h3>文件管理</h3><div className={styles.actions}>
      {(['testdata', 'public'] as const).map(item => <button type="button" key={item}
        className={`button ${scope === item ? '' : 'secondary'}`} aria-pressed={scope === item} onClick={() => {
          setScope(item); setSelected([]); setRenaming(null); setError('');
        }}>{item === 'testdata' ? '测试数据' : '公开附件'}</button>)}
    </div></div>
    <p className={styles.note}>{scope === 'testdata' ? '输入、标准输出与评测程序文件仅供管理员查看。' : '公开附件可从题面下载，使用 file:// 文件链接可在题面引用。'}</p>
    <div className={styles.fileToolbar}>
      <input ref={picker} type="file" multiple hidden aria-label="选择题目文件" disabled={disabled} onChange={event => {
        upload(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '';
      }} />
      {scope === 'testdata' && onAddManualCase ? <button type="button" className="button secondary"
        disabled={disabled || changes.manualCases.length >= AUTHORING_LIMITS.items} onClick={onAddManualCase}><Plus size={15} />添加测试数据</button> : null}
      <button type="button" className="button secondary" disabled={disabled} onClick={() => picker.current?.click()}><Upload size={15} />上传文件</button>
      <button type="button" className="button secondary" disabled={!scoped.length || downloading} onClick={() => void download(selectedRows.length ? selectedRows : scoped)}>
        <Download size={15} />{downloading ? '正在下载…' : selectedRows.length ? '下载所选' : '下载全部'}
      </button>
      <button type="button" className="button secondary" disabled={disabled || !selectedRows.some(row => !isConfig(row))}
        onClick={() => remove(selectedRows.filter(row => !isConfig(row)))}><Trash2 size={15} />删除所选</button>
    </div>
    {scope === 'testdata' ? <>
      <p className={styles.note}>测试数据 ZIP 在保存时自动解包。包内的 config.yaml 或 config.yml 会更新评测设置。</p>
      {changes.manualCases.length ? <div className={styles.cases}>
        <p className={onAddManualCase ? styles.note : styles.fieldError}>
          {onAddManualCase ? '手动添加的测试数据将在保存题目时写入。' : '手动添加的测试数据仅用于传统题，请切换回传统题或移除这些测试数据。'}
        </p>
        {changes.manualCases.map(({ input, output }, index) => <div className={styles.testRow} key={index}>
          <strong>待保存测试点 {index + 1}</strong>
          <span>输入 {fileSize(textEncoder.encode(input).length)} ／ 输出 {fileSize(textEncoder.encode(output).length)}</span>
          <button type="button" className="icon-button" aria-label={`移除待保存测试点 ${index + 1}`} disabled={disabled}
            onClick={() => onChange({ ...changes, manualCases: changes.manualCases.filter((_, indexToKeep) => indexToKeep !== index) })}><Trash2 size={16} /></button>
        </div>)}
      </div> : null}
    </> : null}
    {error ? <p className={styles.fieldError} role="alert">{error}</p> : null}
    {scoped.length ? <div className={styles.fileTableScroll}><table className={styles.fileTable}>
      <thead><tr><th><input type="checkbox" aria-label="选择全部可管理文件" disabled={!removable.length}
        checked={!!removable.length && removable.every(file => selected.includes(file.name))}
        onChange={event => setSelected(event.target.checked ? removable.map(file => file.name) : [])} /></th><th>文件名</th><th>大小</th><th>操作</th></tr></thead>
      <tbody>{scoped.map(row => {
        const key = identity(row), managed = isConfig(row);
        return <tr key={key}><td><input type="checkbox" aria-label={`选择 ${row.name}`} disabled={managed}
          checked={selected.includes(row.name)} onChange={event => setSelected(current => event.target.checked ? [...current, row.name] : current.filter(value => value !== row.name))} /></td>
          <td>{renaming?.key === key ? <div className={styles.fileName}>
            <input value={renaming.value} aria-label="新文件名" onChange={event => setRenaming({ key, value: event.target.value })}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); rename(row, renaming.value); } }} />
            <button type="button" className="button secondary" onClick={() => rename(row, renaming.value)}>确认</button>
            <button type="button" className="button secondary" onClick={() => setRenaming(null)}>取消</button>
          </div> : <span className={styles.fileName}><File size={15} /><span>{row.name}</span>{row.file && !managed ? <small>待保存</small> : null}</span>}</td>
          <td>{fileSize(row.size)}</td>
          <td><div className={styles.fileActions}>
            <button type="button" className="icon-button" aria-label={`下载 ${row.name}`} disabled={downloading} onClick={() => void download([row])}><Download size={16} /></button>
            {!managed ? <>
              <button type="button" className="icon-button" aria-label={`重命名 ${row.name}`} disabled={disabled} onClick={() => setRenaming({ key, value: row.name })}><Pencil size={16} /></button>
              <button type="button" className="icon-button" aria-label={`删除 ${row.name}`} disabled={disabled} onClick={() => remove([row])}><Trash2 size={16} /></button>
            </> : null}
          </div></td></tr>;
      })}</tbody>
    </table></div> : scope === 'public' || !changes.manualCases.length
      ? <p className={styles.note}>{scope === 'testdata' ? '尚无测试数据' : '尚无公开附件'}</p> : null}
  </section>;
}
