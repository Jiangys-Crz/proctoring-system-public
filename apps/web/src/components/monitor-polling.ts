/** One read at a time, including manual refreshes made during a slow poll. */
export function createMonitorPoller(read: (signal: AbortSignal) => Promise<void>, options: {
  intervalMs: number | (() => number);
  timeoutMs?: number;
  visible?: boolean;
}) {
  let stopped = false;
  let visible = options.visible ?? true;
  let queued = false;
  let pending: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };

  function refresh(): Promise<void> {
    clearTimer();
    if (stopped || !visible) return Promise.resolve();
    // An action may have just changed server state. Discard its older read
    // immediately, then serialize a fresh one; never flash an acknowledged
    // alert back to pending while waiting for the refresh to finish.
    if (pending) { queued = true; controller?.abort(); return pending; }
    pending = Promise.resolve().then(async () => {
      do {
        queued = false;
        if (stopped || !visible) break;
        controller = new AbortController();
        const current = controller;
        const deadline = setTimeout(() => current.abort(new DOMException('加载超时，请稍后重试', 'TimeoutError')), options.timeoutMs ?? 15_000);
        try { await read(current.signal); } catch { /* The next poll retries transient errors. */ }
        finally { clearTimeout(deadline); }
      } while (queued && !stopped && visible);
    }).finally(() => {
      controller = undefined;
      pending = undefined;
      if (!stopped && visible) {
        const delay = typeof options.intervalMs === 'function' ? options.intervalMs() : options.intervalMs;
        timer = setTimeout(() => void refresh(), delay);
      }
    });
    return pending;
  }

  return {
    refresh,
    setVisible(next: boolean) {
      if (next === visible || stopped) return;
      visible = next;
      clearTimer();
      if (!next) { queued = false; controller?.abort(); }
      else void refresh();
    },
    stop() { stopped = true; queued = false; clearTimer(); controller?.abort(); },
  };
}

export function startVisiblePolling(read: (signal: AbortSignal) => Promise<void>, intervalMs: number | (() => number)) {
  const poller = createMonitorPoller(read, { intervalMs, visible: !document.hidden, timeoutMs: 25_000 });
  const onVisibility = () => poller.setVisible(!document.hidden);
  document.addEventListener('visibilitychange', onVisibility);
  void poller.refresh();
  return {
    refresh: poller.refresh,
    stop() {
      document.removeEventListener('visibilitychange', onVisibility);
      poller.stop();
    },
  };
}
