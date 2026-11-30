import type { KeyboardEvent } from 'react';

type Edit = { from: number; to: number; text: string; selectFrom: number; selectTo: number };
const headings = [1, 2, 3, 4, 5, 6] as const;
type Heading = (typeof headings)[number];

export const markdownToolbarActions = [
  { format: 2, label: '标题', keys: 'Ctrl/⌘ + Alt + 2' },
  { format: 'bold', label: '加粗', keys: 'Ctrl/⌘ + B' },
  { format: 'italic', label: '斜体', keys: 'Ctrl/⌘ + I' },
  { format: 'ordered', label: '有序列表', keys: 'Ctrl/⌘ + Shift + 7' },
  { format: 'unordered', label: '无序列表', keys: 'Ctrl/⌘ + Shift + 8' },
  { format: 'quote', label: '引用', keys: 'Ctrl/⌘ + Shift + 9' },
  { format: 'code', label: '行内代码', keys: 'Ctrl/⌘ + E' },
  { format: 'link', label: '链接', keys: 'Ctrl/⌘ + K' },
] as const;

export const markdownProblemToolbarActions = [
  { format: 2, label: '标题', keys: 'Ctrl/⌘ + 2' },
  { format: 'bold', label: '加粗', keys: 'Ctrl/⌘ + B' },
  { format: 'italic', label: '斜体', keys: 'Ctrl/⌘ + I' },
  { format: 'underline', label: '下划线', keys: 'Ctrl/⌘ + U' },
  { format: 'strike', label: '删除线', keys: 'Ctrl/⌘ + Shift + S' },
  { format: 'ordered', label: '有序列表', keys: 'Ctrl/⌘ + O' },
  { format: 'unordered', label: '无序列表', keys: 'Ctrl/⌘ + Shift + U' },
  { format: 'quote', label: '引用', keys: 'Ctrl/⌘ + Shift + 9' },
  { format: 'code', label: '行内代码', keys: 'Ctrl/⌘ + Alt + C' },
  { format: 'codeBlock', label: '代码块', keys: 'Ctrl/⌘ + Shift + C' },
  { format: 'link', label: '链接', keys: 'Ctrl/⌘ + L' },
  { format: 'image', label: '图片链接', keys: 'Ctrl/⌘ + Shift + I' },
  { format: 'table', label: '表格', keys: 'Ctrl/⌘ + Alt + Shift + T' },
] as const;

type MarkdownFormat = Heading | (typeof markdownProblemToolbarActions)[number]['format'];

function wrap(value: string, from: number, to: number, opening: string, closing = opening): Edit {
  const selected = value.slice(from, to);
  const start = from - opening.length;
  if (start >= 0 && value.slice(start, from) === opening && value.startsWith(closing, to)) {
    return { from: start, to: to + closing.length, text: selected, selectFrom: start, selectTo: start + selected.length };
  }
  return { from, to, text: opening + selected + closing, selectFrom: from + opening.length, selectTo: to + opening.length };
}

function reference(value: string, from: number, to: number, image = false): Edit {
  const selected = value.slice(from, to);
  const label = selected || (image ? '图片说明' : '链接文字');
  const url = image ? '' : 'https://';
  const opening = image ? '![' : '[';
  const selectFrom = from + opening.length + (selected ? label.length + 2 : 0);
  return { from, to, text: `${opening}${label}](${url})`, selectFrom, selectTo: selectFrom + (selected ? url.length : label.length) };
}

function blockEdit(value: string, from: number, to: number, content: string, selectOffset: number, selectLength: number): Edit {
  const before = from === 0 || value.slice(Math.max(from - 2, 0), from) === '\n\n' ? '' : value[from - 1] === '\n' ? '\n' : '\n\n';
  const after = to === value.length || value.startsWith('\n\n', to) ? '' : value[to] === '\n' ? '\n' : '\n\n';
  const selectFrom = from + before.length + selectOffset;
  return { from, to, text: before + content + after, selectFrom, selectTo: selectFrom + selectLength };
}

function codeBlock(value: string, from: number, to: number): Edit {
  if (from === to) {
    from = from === 0 ? 0 : value.lastIndexOf('\n', from - 1) + 1;
    const nextLine = value.indexOf('\n', to);
    to = nextLine === -1 ? value.length : nextLine;
  }
  const code = value.slice(from, to);
  let fenceLength = 3;
  for (const [run] of code.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, run.length + 1);
  const fence = '`'.repeat(fenceLength);
  const language = 'language';
  const body = code.endsWith('\n') ? code : code + '\n';
  return blockEdit(value, from, to, `${fence}${language}\n${body}${fence}`, fence.length, language.length);
}

function prefixLines(value: string, from: number, to: number, marker: (index: number) => string): Edit {
  const start = from === 0 ? 0 : value.lastIndexOf('\n', from - 1) + 1;
  const lastSelected = to > from && value[to - 1] === '\n' ? to - 1 : to;
  const nextLine = value.indexOf('\n', lastSelected);
  const end = nextLine === -1 ? value.length : nextLine;
  const lines = value.slice(start, end).split('\n');
  const remove = lines.every((line, index) => line.startsWith(marker(index)));
  const text = lines.map((line, index) => {
    const prefix = marker(index);
    if (remove) return line.slice(prefix.length);
    // Replace a Markdown block marker when switching between block formats.
    return prefix + line.replace(/^(?:#{1,6}|\d+\.|[-+*]|>) /, '');
  }).join('\n');
  const selectFrom = from === to ? Math.max(start, from + text.length - (end - start)) : start;
  return { from: start, to: end, text, selectFrom, selectTo: from === to ? selectFrom : start + text.length };
}

function shortcut(event: KeyboardEvent<HTMLTextAreaElement>): MarkdownFormat | undefined {
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  if (event.altKey) {
    if (!event.shiftKey && digit) return headings[Number(digit) - 1];
    return;
  }
  if (event.shiftKey) {
    if (digit === '7') return 'ordered';
    if (digit === '8') return 'unordered';
    if (digit === '9') return 'quote';
    return;
  }
  switch (event.key.toLowerCase()) {
    case 'b': return 'bold';
    case 'i': return 'italic';
    case 'e': return 'code';
    case 'k': return 'link';
  }
}

function problemShortcut(event: KeyboardEvent<HTMLTextAreaElement>): MarkdownFormat | undefined {
  if (event.altKey) {
    if (event.shiftKey && event.code === 'KeyT') return 'table';
    if (!event.shiftKey && event.code === 'KeyC') return 'code';
    return;
  }
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    if (key === 's') return 'strike';
    if (key === 'u') return 'unordered';
    if (key === 'i') return 'image';
    if (key === 'c') return 'codeBlock';
    return;
  }
  const digit = /^Digit([1-6])$/.exec(event.code)?.[1];
  if (digit) return headings[Number(digit) - 1];
  if (key === 'u') return 'underline';
  if (key === 'o') return 'ordered';
  if (key === 'l') return 'link';
}

function formatEdit(field: HTMLTextAreaElement, format: MarkdownFormat): Edit {
  const { value, selectionStart: from, selectionEnd: to } = field;
  if (typeof format === 'number') return prefixLines(value, from, to, () => '#'.repeat(format) + ' ');
  switch (format) {
    case 'bold': return wrap(value, from, to, '**');
    case 'italic': return wrap(value, from, to, '*');
    case 'underline': return wrap(value, from, to, '<u>', '</u>');
    case 'strike': return wrap(value, from, to, '~~');
    case 'code': return wrap(value, from, to, '`');
    case 'codeBlock': return codeBlock(value, from, to);
    case 'link': return reference(value, from, to);
    case 'image': return reference(value, from, to, true);
    case 'table': return blockEdit(value, to, to, '| 列名 | 列名 |\n| --- | --- |\n|  |  |\n|  |  |', 2, 2);
    case 'ordered': return prefixLines(value, from, to, index => `${index + 1}. `);
    case 'unordered': return prefixLines(value, from, to, () => '- ');
    case 'quote': return prefixLines(value, from, to, () => '> ');
  }
}

export function applyMarkdownFormat(field: HTMLTextAreaElement | null, format: MarkdownFormat, onChange: (value: string) => void) {
  if (!field || field.disabled || field.readOnly) return;
  const edit = formatEdit(field, format);
  if (field.maxLength >= 0 && field.value.length - (edit.to - edit.from) + edit.text.length > field.maxLength) return;
  if (field.ownerDocument.activeElement !== field) field.focus();
  field.setSelectionRange(edit.from, edit.to);
  // Native insertion participates in the browser's undo history.
  if (!field.ownerDocument.execCommand?.('insertText', false, edit.text)) {
    field.setRangeText(edit.text, edit.from, edit.to, 'end');
    onChange(field.value);
  }
  field.setSelectionRange(edit.selectFrom, edit.selectTo);
}

export function applyMarkdownShortcut(event: KeyboardEvent<HTMLTextAreaElement>, onChange: (value: string) => void, problem = false) {
  const field = event.currentTarget;
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey === event.metaKey
    || event.getModifierState('AltGraph') || field.disabled || field.readOnly) return;
  const format = (problem ? problemShortcut(event) : undefined) ?? shortcut(event);
  if (format === undefined) return;
  event.preventDefault();
  applyMarkdownFormat(field, format, onChange);
}

export const markdownShortcutHelp = 'Ctrl/⌘ + B 加粗，I 斜体，K 链接，E 行内代码；Ctrl/⌘ + Alt + 1–6 标题；Ctrl/⌘ + Shift + 7 有序列表，8 无序列表，9 引用';
