'use client';

import { memo, useDeferredValue, useRef, useState, type ReactNode, type RefObject } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { applyMarkdownFormat, applyMarkdownShortcut, markdownProblemToolbarActions, markdownShortcutHelp, markdownToolbarActions } from '@cwnupaa/proctor-shared/markdown-shortcuts';
import { rehypeStatementUnderline, statementImageAttachmentName } from '@cwnupaa/proctor-shared';
import { Bold, Braces, Code2, Eye, EyeOff, Heading2, Image, ImagePlus, Italic, Link2, List, ListOrdered, Quote, Strikethrough, Table2, Underline } from 'lucide-react';

const formatIcons = { 2: Heading2, bold: Bold, italic: Italic, ordered: ListOrdered, unordered: List, quote: Quote, code: Code2, link: Link2,
  codeBlock: Braces, image: Image, strike: Strikethrough, table: Table2, underline: Underline };

export function MarkdownFormatButtons({ editor, onChange, disabled, problemAuthoring }: {
  editor: RefObject<HTMLTextAreaElement | null>;
  onChange: (value: string) => void;
  disabled?: boolean;
  problemAuthoring?: boolean;
}) {
  const actions = problemAuthoring ? markdownProblemToolbarActions : markdownToolbarActions;
  return actions.map(({ format, label, keys }) => {
    const Icon = formatIcons[format];
    return <button key={format} type="button" aria-label={label} title={`${label}（${keys}）`} disabled={disabled}
      onMouseDown={event => event.preventDefault()} onClick={() => applyMarkdownFormat(editor.current, format, onChange)}>
      <Icon size={15} aria-hidden="true" />
    </button>;
  });
}

export function problemImageUrl(source: string, problemId?: string, imageUrls?: ReadonlyMap<string, string>) {
  if (source.startsWith('/api/problems/')) return source;
  const name = statementImageAttachmentName(source);
  if (!name) return defaultUrlTransform(source);
  return imageUrls?.get(name) ?? (problemId ? `/api/problems/${encodeURIComponent(problemId)}/file/${encodeURIComponent(name)}` : '');
}

type PreviewImages = { problemId?: string; imageUrls?: ReadonlyMap<string, string> };

export const MarkdownContent = memo(function MarkdownContent({ content, className = '', problemId, imageUrls }: PreviewImages & { content: string; className?: string }) {
  return <div className={`qa-markdown ${className}`}><ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[rehypeStatementUnderline, rehypeKatex]}
    urlTransform={(source, key, node) => key === 'src' && node.tagName === 'img' && (problemId || imageUrls) ? problemImageUrl(source, problemId, imageUrls) : defaultUrlTransform(source)}
    components={{
      a: ({ children, node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener">{children}</a>,
      img: ({ src, alt }) => src ? <img src={String(src)} alt={alt || '图片'} loading="lazy" /> : <span>{alt || '图片附件'}</span>,
    }}>{content}</ReactMarkdown></div>;
});

export function MarkdownComposer({ value, onChange, onUploadImage, placeholder, disabled = false, maxLength = 10000, rows = 7,
  problemAuthoring = false, problemId, imageUrls, renderPreview }: PreviewImages & {
  value: string; onChange: (value: string) => void; onUploadImage?: (file: File) => Promise<string>;
  placeholder?: string; disabled?: boolean; maxLength?: number; rows?: number; problemAuthoring?: boolean;
  renderPreview?: (content: string) => ReactNode;
}) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(true);
  const deferredValue = useDeferredValue(value);
  const previewValue = problemAuthoring ? deferredValue : value;
  async function upload(files: File[]) {
    if (!onUploadImage || disabled || uploading) return;
    const images = files.filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    const initial = editor.current?.value ?? value;
    const start = editor.current?.selectionStart ?? initial.length;
    const end = editor.current?.selectionEnd ?? start;
    setUploading(true); setError('');
    try {
      const markdown: string[] = [];
      for (const file of images) {
        const label = (file.name || '图片').replace(/[\r\n]/g, ' ').replace(/[\\[\]]/g, '\\$&');
        markdown.push(`![${label}](${await onUploadImage(file)})`);
      }
      const field = editor.current;
      if (!field) return;
      const current = field.value;
      const from = current === initial ? start : field.selectionStart;
      const to = current === initial ? end : field.selectionEnd;
      const insertion = `\n${markdown.join('\n\n')}\n`;
      if (current.length - (to - from) + insertion.length > maxLength) throw new Error('插入图片后会超过内容长度上限');
      field.focus();
      field.setSelectionRange(from, to);
      if (!field.ownerDocument.execCommand?.('insertText', false, insertion)) {
        field.setRangeText(insertion, from, to, 'end');
        onChange(field.value);
      }
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : '图片上传失败'); }
    finally { setUploading(false); }
  }
  return <div className={`qa-markdown-composer${problemAuthoring ? ' problem-markdown-composer' : ''}`}>
    <div className="qa-markdown-toolbar">
      <strong title={markdownShortcutHelp}>Markdown</strong>
      <div role="group" aria-label="Markdown 格式">
        <MarkdownFormatButtons editor={editor} onChange={onChange} disabled={disabled || uploading} problemAuthoring={problemAuthoring} />
        {onUploadImage ? <button type="button" title="上传图片" onClick={() => fileInput.current?.click()} disabled={disabled || uploading}><ImagePlus size={15} />{uploading ? '上传中' : '图片'}</button> : null}
        <input ref={fileInput} type="file" accept={problemAuthoring ? 'image/png,image/jpeg,image/webp' : 'image/*'} multiple hidden onChange={event => { void upload(Array.from(event.target.files || [])); event.target.value = ''; }} />
        {problemAuthoring ? <button type="button" aria-pressed={preview} onClick={() => setPreview(!preview)}>
          {preview ? <EyeOff size={15} /> : <Eye size={15} />}{preview ? '隐藏预览' : '实时预览'}
        </button> : null}
      </div>
    </div>
    <div className={`qa-markdown-live${preview ? '' : ' qa-markdown-editor-only'}`}>
      <textarea ref={editor} aria-label={problemAuthoring ? 'Markdown 编辑' : undefined} rows={rows} maxLength={maxLength} value={value} onChange={event => onChange(event.target.value)}
        onKeyDown={event => { if (!uploading) applyMarkdownShortcut(event, onChange, problemAuthoring); }}
        onPaste={event => { const files = Array.from(event.clipboardData.files); if (onUploadImage && !disabled && files.some(file => file.type.startsWith('image/'))) { event.preventDefault(); void upload(files); } }}
        onDragOver={event => { if (problemAuthoring && onUploadImage && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={event => { if (problemAuthoring && onUploadImage && event.dataTransfer.files.length) { event.preventDefault(); void upload(Array.from(event.dataTransfer.files)); } }}
        placeholder={placeholder} disabled={disabled} />
      {preview ? <div className="qa-markdown-preview" aria-label="内容预览">
        {renderPreview ? renderPreview(previewValue) : <MarkdownContent content={previewValue} problemId={problemId} imageUrls={imageUrls} />}
      </div> : null}
    </div>
    <div className="qa-markdown-status"><span>{value.length}/{maxLength}</span>{error ? <b role="alert">{error}</b> : null}</div>
  </div>;
}
