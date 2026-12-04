import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { net, session, type DownloadItem } from 'electron';
import { CancellationToken, type NsisUpdater } from 'electron-updater';
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor';
import { validateUpdateFile, type UpdateFile } from './client-updater';

const maxInstallerBytes = 1024 ** 3;
const installerTimeoutMs = 15 * 60_000;
const installerIdleTimeoutMs = 90_000;
class UpdateTransportError extends Error {}

// Electron uses the system certificate store, including the trusted intranet CA.
export function readUpdateManifest(url: string, timeoutMs = 15_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, redirect: 'error', session: session.fromPartition('client-version-check'), useSessionCookies: false });
    const timer = setTimeout(() => { request.abort(); reject(new Error('客户端版本检查超时，请重试')); }, timeoutMs);
    request.on('error', () => { clearTimeout(timer); reject(new Error('无法连接版本服务器，请检查网络与证书')); });
    request.on('response', response => {
      if (response.statusCode !== 200) { clearTimeout(timer); request.abort(); reject(new Error('版本服务器暂不可用，请重试')); return; }
      let bytes = 0; const chunks: Buffer[] = [];
      response.on('data', chunk => { bytes += chunk.length; if (bytes > 128 * 1024) { request.abort(); clearTimeout(timer); reject(new Error('版本信息过大')); } else chunks.push(Buffer.from(chunk)); });
      response.on('end', () => { clearTimeout(timer); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('版本信息格式无效')); } });
      response.on('error', () => { clearTimeout(timer); reject(new Error('版本服务器连接中断，请重试')); });
    });
    request.end();
  });
}
function transferPercent(bytes: number, hint?: number) {
  return typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? Math.min(99, bytes / hint * 100) : 0;
}

export async function matchesUpdateFile(filename: string, file: Pick<UpdateFile, 'sha512'>) {
  const info = await stat(filename).catch(() => null);
  if (!info?.isFile() || info.size > maxInstallerBytes) return false;
  const digest = createHash('sha512');
  let bytes = 0;
  for await (const chunk of createReadStream(filename)) {
    bytes += chunk.length;
    if (bytes > maxInstallerBytes) return false;
    digest.update(chunk);
  }
  return digest.digest('base64') === file.sha512;
}
async function downloadMacAttempt(url: string, filename: string, file: UpdateFile, progress: (percent: number) => void, direct: boolean) {
  const attempt = randomUUID();
  const temporary = `${filename}.${attempt}.partial`;
  const downloadSession = session.fromPartition(`client-installer-${attempt}`, { cache: false });
  if (direct) await downloadSession.setProxy({ mode: 'direct' });
  try {
    await new Promise<void>((resolve, reject) => {
      let item: DownloadItem | undefined, complete = false, receivedBytes = 0;
      // Reject redirects and late requests after cancellation. Each download has
      // its own session so retries cannot consume an earlier download event.
      downloadSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: complete || details.url !== url }));
      const finish = (error?: Error) => {
        if (complete) return; complete = true; clearTimeout(timer); clearTimeout(idle);
        if (error) { item?.cancel(); reject(error); } else resolve();
      };
      const timer = setTimeout(() => finish(new UpdateTransportError('下载超时，请重试')), installerTimeoutMs);
      const idle = setTimeout(() => finish(new UpdateTransportError('长时间未收到安装包数据，请重试')), installerIdleTimeoutMs);
      const received = (_event: Electron.Event, candidate: DownloadItem) => {
        if (complete) { _event.preventDefault(); candidate.cancel(); return; }
        item = candidate;
        if (item.getURLChain().some(value => value !== url)) {
          finish(new Error('更新地址已变化，请重新检查更新')); return;
        }
        item.setSavePath(temporary);
        item.on('updated', (_event, state) => {
          if (complete) return;
          const bytes = candidate.getReceivedBytes();
          if (bytes > maxInstallerBytes) { finish(new Error('安装包超过 1 GiB 下载上限')); return; }
          if (bytes > receivedBytes) { receivedBytes = bytes; idle.refresh(); }
          if (state === 'interrupted') finish(new UpdateTransportError('下载连接中断，请重试'));
          else progress(transferPercent(bytes, file.size ?? candidate.getTotalBytes()));
        });
        item.once('done', (_event, state) => finish(state === 'completed' ? undefined : new UpdateTransportError('下载未完成，请重试')));
      };
      downloadSession.once('will-download', received);
      try { downloadSession.downloadURL(url); } catch { finish(new UpdateTransportError('无法启动更新下载')); }
    });
    await chmod(temporary, 0o600);
    if (!await matchesUpdateFile(temporary, file)) throw new Error('安装包校验失败，请重新下载');
    await rename(temporary, filename); progress(100);
    return filename;
  } finally { await rm(temporary, { force: true }); }
}

export async function downloadMacInstaller(file: UpdateFile, origin: string, directory: string, progress: (percent: number) => void) {
  validateUpdateFile(file, origin, 'dmg');
  const url = new URL(file.url, origin).href;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, path.basename(new URL(url).pathname));
  if (await matchesUpdateFile(filename, file)) { progress(100); return filename; }
  try { return await downloadMacAttempt(url, filename, file, progress, false); }
  catch (error) {
    if (!(error instanceof UpdateTransportError)) throw error;
    progress(0);
    return downloadMacAttempt(url, filename, file, progress, true);
  }
}

function isInterruptedWindowsDownload(error: unknown) {
  if (error instanceof UpdateTransportError) return true;
  if (!(error instanceof Error)) return false;
  const networkErrors = /net::ERR_(?:CONNECTION_\w+|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|NAME_NOT_RESOLVED|CONTENT_LENGTH_MISMATCH|INCOMPLETE_CHUNKED_ENCODING)\b/i;
  return networkErrors.test(error.message) || /Request (?:timed out|has been aborted)\b/i.test(error.message);
}

export async function downloadWindowsInstaller(updater: NsisUpdater, file: UpdateFile, origin: string, progress: (percent: number) => void) {
  validateUpdateFile(file, origin, 'exe');
  const url = new URL(file.url, origin).href;
  const network = updater.netSession;
  let responseError: Error | undefined;
  // The metadata and NSIS feed already agreed on this URL. Only the approved
  // installer may be requested during transfer, regardless of proxy behavior.
  network.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== url }));
  network.webRequest.onHeadersReceived((details, callback) => {
    if (details.statusCode !== 200) {
      const message = `安装包下载失败（HTTP ${details.statusCode}）`;
      const retryable = [408, 429, 502, 503, 504].includes(details.statusCode);
      responseError = retryable ? new UpdateTransportError(message) : new Error(message);
    }
    callback({ cancel: Boolean(responseError) });
  });
  async function attempt() {
    responseError = undefined;
    const cancellation = new CancellationToken();
    const timeout = setTimeout(() => cancellation.cancel(), installerTimeoutMs);
    const idle = setTimeout(() => cancellation.cancel(), installerIdleTimeoutMs);
    // electron-updater emits no progress events for chunked bodies. Observe
    // the same response that it pipes through its digest and signature checks.
    const executor = (updater as NsisUpdater & { httpExecutor: Pick<ElectronHttpExecutor, 'createRequest'> }).httpExecutor;
    const createRequest = executor.createRequest;
    executor.createRequest = function (options, callback) {
      return createRequest.call(this, options, (response: Electron.IncomingMessage) => {
        callback(response);
        if (response.statusCode !== 200) return;
        let bytes = 0, lastPercent = -1;
        const hint = file.size ?? Number(response.headers['content-length']);
        response.on('data', (chunk: Buffer) => {
          if (cancellation.cancelled) return;
          bytes += chunk.length;
          if (bytes > maxInstallerBytes) {
            responseError = new Error('安装包超过 1 GiB 下载上限');
            cancellation.cancel();
            return;
          }
          idle.refresh();
          const percent = Math.floor(transferPercent(bytes, hint));
          if (percent !== lastPercent) { lastPercent = percent; progress(percent); }
        });
        response.once('end', () => clearTimeout(idle));
      });
    };
    try {
      const paths = await updater.downloadUpdate(cancellation);
      if (responseError) throw responseError;
      return paths;
    } catch (error) {
      if (responseError) throw responseError;
      if (cancellation.cancelled) throw new UpdateTransportError('安装包下载超时，请重试');
      throw error;
    } finally {
      clearTimeout(timeout);
      clearTimeout(idle);
      executor.createRequest = createRequest;
      cancellation.dispose();
    }
  }
  let direct = false;
  try {
    let installerPaths: string[];
    try { installerPaths = await attempt(); }
    catch (error) {
      if (!isInterruptedWindowsDownload(error)) throw error;
      await network.setProxy({ mode: 'direct' });
      direct = true;
      await network.closeAllConnections();
      progress(0);
      installerPaths = await attempt();
    }
    const [installer] = installerPaths;
    if (installerPaths.length !== 1 || !await matchesUpdateFile(installer, file)) {
      if (installer) await rm(installer, { force: true });
      throw new Error('安装包 SHA-512 校验失败，请重新下载');
    }
  } finally {
    network.webRequest.onHeadersReceived(null);
    network.webRequest.onBeforeRequest((details, callback) => callback({ cancel: new URL(details.url).origin !== origin }));
    if (direct) {
      try {
        await network.setProxy({ mode: 'system' });
        await network.closeAllConnections();
      } catch (error) {
        updater.logger?.warn(`恢复更新代理配置失败：${String(error)}`);
      }
    }
  }
}
