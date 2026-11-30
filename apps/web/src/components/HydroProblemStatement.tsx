'use client';

import { ExternalLink } from 'lucide-react';
import { memo } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { CodePreview } from './CodeHighlight';
import { rehypeStatementUnderline, sanitizeStatementHtml, statementAttachmentHref } from '@cwnupaa/proctor-shared';
import { problemImageUrl } from './MarkdownComposer';

type ImagePreview = { problemId?: string; imageUrls?: ReadonlyMap<string, string> };

function localizedContent(content: string) {
  const source = content.trim();
  if (!source.startsWith('{') && !source.startsWith('[') && !source.startsWith('"')) return content;
  try {
    const parsed = JSON.parse(source) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const translations = parsed as Record<string, unknown>;
      for (const key of ['zh-CN', 'zh_CN', 'zh', 'cn', 'default', 'en']) {
        if (typeof translations[key] === 'string') return translations[key] as string;
      }
      const first = Object.values(translations).find((value): value is string => typeof value === 'string');
      if (first) return first;
    }
  } catch { /* Plain Hydro statement. */ }
  return content;
}

function parseSamples(content: string) {
  const samples: Record<string, { input?: string; output?: string }> = {};
  const emitted = new Set<string>();
  const markdown = content.replace(/```(input|output)(\d*)\s*\n([\s\S]*?)```/gi, (_all, kind: string, index: string, value: string) => {
    const key = index || '1';
    samples[key] ||= {};
    samples[key][kind.toLowerCase() as 'input' | 'output'] = value.trimEnd();
    if (emitted.has(key)) return '';
    emitted.add(key);
    return `\n\n[[HYDRO_SAMPLE_${key}]]\n\n`;
  });
  return { markdown, samples };
}

function normalizeHtmlImages(html: string, problemId?: string, imageUrls?: ReadonlyMap<string, string>) {
  return sanitizeStatementHtml(html, {
    rewriteImageUrl: source => problemImageUrl(source, problemId, imageUrls),
    rewriteLinkUrl: source => problemId ? statementAttachmentHref(source, problemId) : source,
  });
}

function MarkdownSegment({ content, problemId, imageUrls }: ImagePreview & { content: string }) {
  const parsed = parseSamples(content);
  return <>{parsed.markdown.split(/(\[\[HYDRO_SAMPLE_[^\]]+\]\])/g).map((chunk, index) => {
    const token = chunk.match(/^\[\[HYDRO_SAMPLE_(.+)\]\]$/);
    if (token) {
      const sample = parsed.samples[token[1]] || {};
      return <section className="hydro-sample" key={`sample-${token[1]}-${index}`}><div className="hydro-sample-title">样例 {token[1]}</div><div className="hydro-sample-grid">{sample.input !== undefined ? <div><span>输入</span><CodePreview code={sample.input} language="text" copyable /></div> : null}{sample.output !== undefined ? <div><span>输出</span><CodePreview code={sample.output} language="text" copyable /></div> : null}</div></section>;
    }
    if (!chunk) return null;
    return <div className="hydro-markdown ks-grading-hydro-markdown" key={`markdown-${index}`}><ReactMarkdown
      urlTransform={(url, key, node) => key === 'src' && node.tagName === 'img'
        ? problemImageUrl(url, problemId, imageUrls)
        : defaultUrlTransform(key === 'href' && problemId ? statementAttachmentHref(url, problemId) : url)}
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeStatementUnderline, rehypeKatex]}
      components={{
        a: ({ children, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener">{children}<ExternalLink size={12} /></a>,
        img: ({ src, alt }) => src ? <img src={String(src)} alt={alt || ''} loading="lazy" /> : <span>{alt || '图片附件'}</span>,
        code: ({ className, children }: any) => {
          const source = String(children).replace(/\n$/, '');
          const language = className?.match(/language-([\w.+-]+)/)?.[1] || 'text';
          return className || String(children).includes('\n')
            ? <CodePreview code={source} language={language} showLineNumbers />
            : <code className="hydro-inline-code">{children}</code>;
        },
        pre: ({ children }) => <>{children}</>,
      }}
    >{chunk}</ReactMarkdown></div>;
  })}</>;
}

export const HydroProblemStatement = memo(function HydroProblemStatement({ content, html, problemId, imageUrls, contentIsLocalized = false }: ImagePreview & {
  content: string; html: boolean; contentIsLocalized?: boolean;
}) {
  const localized = (contentIsLocalized ? content : localizedContent(content)).replace(/\r\n?/g, '\n');
  if (!localized.trim()) return <div className="exam-overview-empty">暂无题面内容</div>;
  if (html) return <div className="statement-html ks-grading-hydro-html" dangerouslySetInnerHTML={{ __html: normalizeHtmlImages(localized, problemId, imageUrls) }} />;
  return <MarkdownSegment content={localized} problemId={problemId} imageUrls={imageUrls} />;
});
