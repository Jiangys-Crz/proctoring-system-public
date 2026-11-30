export type ExamBrowserPolicy = {
  allowedExternalUrls: string[];
  blockedUrls: string[];
};

export function readExamBrowserPolicy(value: unknown): ExamBrowserPolicy {
  const policy = value as Partial<ExamBrowserPolicy> | null;
  const rules = (items: unknown) => Array.isArray(items) ? items.slice(0, 100).filter((item): item is string => {
    if (typeof item !== 'string' || item.length > 2048 || /[\\\s]/.test(item)) return false;
    const prefix = item.endsWith('/**');
    try {
      const url = new URL(prefix ? item.slice(0, -2) : item);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
        && !url.href.includes('*') && (!prefix || !url.search) && url.href === (prefix ? item.slice(0, -2) : item);
    } catch { return false; }
  }) : [];
  return { allowedExternalUrls: rules(policy?.allowedExternalUrls), blockedUrls: rules(policy?.blockedUrls) };
}

function networkUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

function matches(url: URL, rules: string[]) {
  return rules.some(rule => {
    if (!rule.endsWith('/**')) return url.href === rule;
    const prefix = rule.slice(0, -2);
    const address = url.origin + url.pathname;
    return address.startsWith(prefix) || address === prefix.slice(0, -1);
  });
}

export function examBrowserBlocked(raw: string, policy: ExamBrowserPolicy) {
  const url = networkUrl(raw);
  return Boolean(url && matches(url, policy.blockedUrls));
}

export function examBrowserExternalLink(raw: string, judgeOrigin: string, policy: ExamBrowserPolicy) {
  const url = networkUrl(raw);
  return Boolean(url && url.origin !== judgeOrigin && !matches(url, policy.blockedUrls) && matches(url, policy.allowedExternalUrls));
}

export function examBrowserExternalRequest(raw: string, source: string, judgeOrigin: string, type: string, method: string, policy: ExamBrowserPolicy) {
  if (!['GET', 'HEAD'].includes(method)) return false;
  const url = networkUrl(raw);
  if (url && (url.origin === judgeOrigin || matches(url, policy.blockedUrls))) return false;
  if (type === 'mainFrame' || type === 'subFrame') return Boolean(url && matches(url, policy.allowedExternalUrls));
  const from = networkUrl(source);
  if (!from || !examBrowserExternalLink(from.href, judgeOrigin, policy)) return false;
  if (!url) return type === 'other' && examBrowserExternalDownload(raw, from.href, judgeOrigin, policy);
  return ['script', 'stylesheet', 'font', 'image', 'media', 'xhr', 'object', 'other'].includes(type)
    && (url.origin === from.origin || matches(url, policy.allowedExternalUrls));
}

export function examBrowserExternalDownload(raw: string, source: string, judgeOrigin: string, policy: ExamBrowserPolicy) {
  if (examBrowserExternalLink(raw, judgeOrigin, policy)) return true;
  if (!examBrowserExternalLink(source, judgeOrigin, policy)) return false;
  try {
    const target = new URL(raw);
    return target.protocol === 'blob:' && target.origin === new URL(source).origin;
  } catch { return false; }
}
