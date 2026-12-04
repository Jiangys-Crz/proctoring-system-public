// The HTML players have already been authorized on their initial GET.
export function watchPlaybackAccess(interval, onChange) {
  const url = new URL(location.href);
  url.searchParams.set('check', '1');
  let stopped = false, state = 'granted', request;
  let timer = setTimeout(check, interval);

  async function check() {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), interval);
    let next = 'unavailable';
    try {
      const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (response.status === 204) next = 'granted';
      else if ([401, 403, 404].includes(response.status)) next = 'denied';
      void response.body?.cancel().catch(() => {});
    } catch { /* Transient failures are rechecked. */ }
    finally { clearTimeout(timeout); request = undefined; }
    if (stopped) return;
    if (next !== state) { state = next; onChange(next); }
    if (!stopped && next !== 'denied') timer = setTimeout(check, interval);
  }
  return () => { stopped = true; clearTimeout(timer); request?.abort(); };
}
