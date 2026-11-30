import { UploadSecurityError } from './upload-security';
import { transferConcurrency } from './transfer-concurrency';

type WaitingUpload = { resolve: (release: () => void) => void; cleanup: () => void };

/** Login materials have bounded capacity. Queued requests have not read or copied their multipart body. */
export function createMaterialUploadAdmission(maximum = 2, maxQueued = 32, timeoutMs = 30_000) {
  let active = 0;
  const waiting: WaitingUpload[] = [];
  function releaseSlot() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next) { next.cleanup(); next.resolve(releaseSlot()); }
      else active--;
    };
  }
  return function acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new UploadSecurityError('上传已取消，请重试', 408));
    if (active < maximum) { active++; return Promise.resolve(releaseSlot()); }
    if (waiting.length >= maxQueued) return Promise.reject(new UploadSecurityError('材料上传服务繁忙，请稍后重试', 429));
    return new Promise((resolve, reject) => {
      const fail = (error: UploadSecurityError) => {
        const index = waiting.indexOf(entry);
        if (index === -1) return;
        waiting.splice(index, 1); entry.cleanup(); reject(error);
      };
      const onAbort = () => fail(new UploadSecurityError('上传已取消，请重试', 408));
      const timer = setTimeout(() => fail(new UploadSecurityError('材料上传服务繁忙，请稍后重试', 429)), timeoutMs);
      const entry: WaitingUpload = { resolve, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
      waiting.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
}

const shared = globalThis as typeof globalThis & { materialUploadAdmission?: ReturnType<typeof createMaterialUploadAdmission> };
export const acquireMaterialUploadSlot = shared.materialUploadAdmission
  ??= createMaterialUploadAdmission(transferConcurrency('UPLOAD_MATERIAL_MAX_CONCURRENT', 6, 12), 96, 30_000);
