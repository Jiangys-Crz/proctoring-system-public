import { z } from 'zod';

function normalizedPattern(value: string) {
  if (/[\\\s]/.test(value)) return null;
  const prefix = value.endsWith('/**');
  try {
    const url = new URL(prefix ? value.slice(0, -2) : value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash
      || url.href.includes('*') || (prefix && url.search)) return null;
    return url.href + (prefix ? '**' : '');
  } catch { return null; }
}

const pattern = z.string().trim().min(1).max(2048).transform((value, ctx) => {
  const normalized = normalizedPattern(value);
  if (normalized !== null) return normalized;
  ctx.addIssue({ code: 'custom', message: '请输入 HTTP/HTTPS 地址。路径以 /** 结尾时允许该目录及其子路径' });
  return z.NEVER;
});

export const ExamBrowserPolicySchema = z.object({
  allowedExternalUrls: z.array(pattern).max(100).default([]),
  blockedUrls: z.array(pattern).max(100).default([]),
}).transform(policy => ({
  allowedExternalUrls: [...new Set(policy.allowedExternalUrls)],
  blockedUrls: [...new Set(policy.blockedUrls)],
}));

export type ExamBrowserPolicy = z.infer<typeof ExamBrowserPolicySchema>;

export function examBrowserPolicy(value: unknown): ExamBrowserPolicy {
  const result = ExamBrowserPolicySchema.safeParse(value);
  return result.success ? result.data : { allowedExternalUrls: [], blockedUrls: [] };
}
