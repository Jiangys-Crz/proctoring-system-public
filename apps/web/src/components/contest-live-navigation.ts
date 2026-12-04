type LiveArea = 'contests' | 'displays';

export function liveManagementHref(area: LiveArea, options: {
  examId?: string;
  query?: string;
  tab?: string;
  fromDisplay?: boolean;
} = {}) {
  const params = new URLSearchParams();
  if (options.query) params.set('q', options.query);
  if (area === 'contests' && options.examId) {
    if (options.tab) params.set('tab', options.tab);
    if (options.fromDisplay) params.set('from', 'display');
  }
  const path = `/dashboard/live/${area}${options.examId ? '/' + encodeURIComponent(options.examId) : ''}`;
  return params.size ? `${path}?${params}` : path;
}
