'use client';

import { useEffect, useRef, useState, type MouseEvent } from 'react';

function escapeHtml(value: string) { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
const keywordGroups: Record<string, string> = {
  c: 'auto break case char const continue default do double else enum extern float for goto if int long register return short signed sizeof static struct switch typedef union unsigned void volatile while include define',
  cpp: 'alignas alignof auto bool break case catch char class const constexpr continue default delete do double else enum explicit export extern float for friend if inline int long namespace new noexcept nullptr operator private protected public register reinterpret_cast return short signed sizeof static struct switch template this throw try typedef typename union unsigned using virtual void volatile while include define',
  cc: 'alignas alignof auto bool break case catch char class const constexpr continue default delete do double else enum explicit export extern float for friend if inline int long namespace new noexcept nullptr operator private protected public register reinterpret_cast return short signed sizeof static struct switch template this throw try typedef typename union unsigned using virtual void volatile while include define',
  python: 'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield True False None',
  py: 'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield True False None',
  java: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null',
  js: 'as async await break case catch class const continue debugger default delete do else export extends false finally for from function get if import in instanceof let new null of return set static super switch this throw true try typeof var void while with yield',
  ts: 'as async await break case catch class const continue debugger default delete do else export extends false finally for from function if implements import in instanceof interface let namespace new null of private protected public readonly return static super switch this throw true try type typeof var void while yield',
  go: 'break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var',
  rs: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
};
function languageKey(language: string) {
  const value = language.toLowerCase().trim();
  const key = value.split('.')[0];
  if (key === 'c++' || key === 'cpp' || key === 'cxx' || key.startsWith('cpp')) return 'cpp';
  if (key === 'c#' || key === 'cs' || key === 'csharp') return 'java';
  if (key === 'py' || key.startsWith('python')) return 'python';
  if (key === 'js' || key.startsWith('javascript')) return 'js';
  if (key === 'ts' || key.startsWith('typescript')) return 'ts';
  return key;
}
export function highlightCode(source: string, language = '') {
  const keywords = new Set((keywordGroups[languageKey(language)] || '').split(/\s+/)); const token = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/g; let html = ''; let cursor = 0; let match: RegExpExecArray | null;
  while ((match = token.exec(source))) { html += escapeHtml(source.slice(cursor, match.index)); const value = match[0]; const escaped = escapeHtml(value); let cls = ''; if (/^(\/\/|#|\/\*)/.test(value)) cls = 'code-token-comment'; else if (/^["'`]/.test(value)) cls = 'code-token-string'; else if (/^\d/.test(value)) cls = 'code-token-number'; else if (keywords.has(value)) cls = 'code-token-keyword'; else if (/^[A-Z][A-Za-z0-9_$]*$/.test(value)) cls = 'code-token-type'; html += cls ? `<span class="${cls}">${escaped}</span>` : escaped; cursor = match.index + value.length; }
  return html + escapeHtml(source.slice(cursor));
}

function copyWithSelection(text: string, button: HTMLButtonElement) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.style.cssText = 'position:fixed;left:-9999px;top:0';
  // Elements outside the active modal dialog are inert and cannot be selected.
  (button.closest('dialog[open]') ?? document.body).appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    return document.execCommand('copy');
  } finally {
    textarea.remove();
    button.focus({ preventScroll: true });
  }
}

export function CopyTextButton({ text, label = '复制', className = 'code-copy-button' }: {
  text: string; label?: string; className?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);

  async function copy(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch { /* Use selection copying when clipboard access is denied. */ }
    if (!copied) {
      try { copied = copyWithSelection(text, button); } catch { /* Show failure feedback. */ }
    }
    if (!button.isConnected) return;
    setState(copied ? 'copied' : 'failed');
    window.clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setState('idle'), 1600);
  }

  return <button type="button" className={`${className} ${state}`} onClick={copy} aria-live="polite">
    {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : label}
  </button>;
}

export function CodePreview({ code, language, className = '', copyable = false, toolbarLabel, languageLabel, showLineNumbers = false }: { code: string; language?: string; className?: string; copyable?: boolean; toolbarLabel?: string; languageLabel?: string; showLineNumbers?: boolean }) {
  const hasToolbar = Boolean(toolbarLabel || languageLabel);
  const lines = code.split('\n');
  const copyButton = copyable ? <CopyTextButton text={code} /> : null;
  return <div className={`code-preview-shell${copyable ? ' code-preview-shell-copyable' : ''}${hasToolbar ? ' code-preview-shell-toolbar' : ''} ${className}`}>{hasToolbar ? <div className="code-preview-toolbar">{toolbarLabel ? <span className="code-preview-toolbar-label">{toolbarLabel}</span> : <span />}{languageLabel ? <span className="code-preview-toolbar-language">{languageLabel}</span> : null}{copyButton}</div> : null}<pre className={`code-preview${showLineNumbers ? ' code-preview-with-lines' : ''}`}>{showLineNumbers ? <span className="code-line-numbers" aria-hidden="true">{lines.map((_, index) => <span key={index}>{index + 1}</span>)}</span> : null}<code dangerouslySetInnerHTML={{ __html: highlightCode(code, language) || '&nbsp;' }} /></pre>{copyable && !hasToolbar ? copyButton : null}</div>;
}

export function CodeEditor({ value, onChange, language, placeholder, rows = 18, className = '' }: { value: string; onChange: (value: string) => void; language?: string; placeholder?: string; rows?: number; className?: string }) {
  const previewRef = useRef<HTMLPreElement>(null);
  function syncScroll(event: React.UIEvent<HTMLTextAreaElement>) { if (previewRef.current) { previewRef.current.scrollTop = event.currentTarget.scrollTop; previewRef.current.scrollLeft = event.currentTarget.scrollLeft; } }
  return <div className={`code-editor ${className}`} style={{ minHeight: `${Math.max(12, rows) * 1.65}em` }}><pre ref={previewRef} className="code-editor-highlight" aria-hidden="true"><code dangerouslySetInnerHTML={{ __html: highlightCode(value, language) || '&nbsp;' }} /></pre><textarea value={value} onChange={event => onChange(event.target.value)} onScroll={syncScroll} placeholder={placeholder} spellCheck={false} aria-label="代码编辑器" /></div>;
}
