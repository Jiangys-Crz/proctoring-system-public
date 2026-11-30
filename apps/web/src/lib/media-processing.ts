import { UploadSecurityError } from './upload-security';

const mediaBusy = () => new UploadSecurityError('媒体校验服务繁忙，请稍后重试', 429);
const mediaCancelled = () => new UploadSecurityError('上传已取消，请重试', 408);

/** Bound CPU-heavy decoders independently of the number of uploads in flight. */
export function createMediaProcessingQueue(maximum: number, queueLimit = 16, timeoutMs = 30_000) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function processMedia<T>(operation: () => Promise<T>, busy = mediaBusy, signal?: AbortSignal, cancelled = mediaCancelled): Promise<T> {
    if (signal?.aborted) throw cancelled();
    if (active >= maximum) {
      if (waiting.length >= queueLimit) throw busy();
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
        const resume = () => { cleanup(); resolve(); };
        const remove = (error: () => Error) => {
          const index = waiting.indexOf(resume);
          if (index === -1) return;
          waiting.splice(index, 1);
          cleanup(); reject(error());
        };
        const abort = () => remove(cancelled);
        const timer = setTimeout(() => remove(busy), timeoutMs);
        waiting.push(resume);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    } else active++;
    try {
      if (signal?.aborted) throw cancelled();
      return await operation();
    }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const configured = Number(process.env.MEDIA_VALIDATION_CONCURRENCY || 2);
const concurrency = Number.isSafeInteger(configured) ? Math.max(1, Math.min(8, configured)) : 2;
// Route bundles may load separate copies of this module in the same process.
// They must share admission, or each route gets another full decoder budget.
const shared = globalThis as typeof globalThis & { mediaProcessingQueue?: ReturnType<typeof createMediaProcessingQueue> };
const queue = shared.mediaProcessingQueue ??= createMediaProcessingQueue(concurrency);
export function processMedia<T>(operation: () => Promise<T>, signal?: AbortSignal) {
  // Error identity belongs to the caller's route bundle, even if another
  // bundle created the shared queue.
  return queue(operation, mediaBusy, signal, mediaCancelled);
}
