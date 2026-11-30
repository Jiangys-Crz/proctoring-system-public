type ImageDownload = {
  key: string;
  controller: AbortController;
  load: (signal: AbortSignal) => Promise<Blob>;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (error: unknown) => void;
  users: number;
  url?: string;
};

const downloads = new Map<string, ImageDownload>();
const waiting = new Set<ImageDownload>();
const parallelDownloads = 4;
let active = 0;

function drain() {
  while (active < parallelDownloads && waiting.size) {
    const entry = waiting.values().next().value!;
    waiting.delete(entry);
    active++;
    void (async () => {
      try {
        const blob = await entry.load(entry.controller.signal);
        if (entry.controller.signal.aborted) throw entry.controller.signal.reason;
        entry.url = URL.createObjectURL(blob);
        entry.resolve(entry.url);
      } catch (error) {
        if (downloads.get(entry.key) === entry) downloads.delete(entry.key);
        entry.reject(error);
      } finally {
        active--;
        drain();
      }
    })();
  }
}

export function acquireContestImage(key: string, load: ImageDownload['load']) {
  let entry = downloads.get(key);
  if (!entry) {
    let resolve!: ImageDownload['resolve'], reject!: ImageDownload['reject'];
    const promise = new Promise<string>((done, fail) => { resolve = done; reject = fail; });
    entry = { key, controller: new AbortController(), load, promise, resolve, reject, users: 0 };
    downloads.set(key, entry);
    waiting.add(entry);
  }
  const current = entry;
  current.users++;
  drain();
  let released = false;
  return {
    url: current.promise,
    release() {
      if (released) return;
      released = true;
      current.users--;
      // React can remount a consumer within the same commit.
      queueMicrotask(() => {
        if (current.users || downloads.get(key) !== current) return;
        downloads.delete(key);
        current.controller.abort();
        if (waiting.delete(current)) current.reject(current.controller.signal.reason);
        if (current.url) URL.revokeObjectURL(current.url);
      });
    },
  };
}
