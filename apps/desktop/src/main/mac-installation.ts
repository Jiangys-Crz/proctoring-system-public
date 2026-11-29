import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { App, Dialog } from 'electron';
import { writeStartupDiagnostic } from './startup';

type MacApp = Pick<App, 'isPackaged' | 'isInApplicationsFolder' | 'getVersion' | 'getPath' | 'quit'>;
type MacDialog = Pick<Dialog, 'showMessageBox' | 'showErrorBox'>;
const run = promisify(execFile);

async function installMacApplication(app: MacApp): Promise<'installed' | 'busy'> {
  const helper = path.join(path.dirname(app.getPath('exe')), 'proctor-install');
  let destination: string;
  try {
    const { stdout } = await run(helper, [], { timeout: 300_000 });
    destination = stdout.replace(/\n$/, '');
  } catch (error) {
    const failure = error as Error & { code?: number | string; stderr?: string };
    if (failure.code === 10) return 'busy';
    throw new Error(failure.stderr?.trim() || failure.message);
  }
  try { await run('/usr/bin/open', ['-n', '-a', destination], { timeout: 10_000 }); }
  catch (error) {
    writeStartupDiagnostic(app, 'mac-open-after-install', String(error));
    throw new Error('新版已安装。请从“应用程序”手动重新打开客户端。');
  }
  return 'installed';
}

/** Run before the instance lock: opening a new DMG must not silently activate an old copy. */
export async function ensureMacInstallation(app: MacApp, dialog: MacDialog, install = installMacApplication) {
  if (!app.isPackaged || app.isInApplicationsFolder()) return true;
  const bundleParent = path.resolve(app.getPath('exe'), '../../../..');
  if (bundleParent === path.join(app.getPath('home'), 'Applications')) return true;
  const version = app.getVersion();
  const choice = await dialog.showMessageBox({
    type: 'info', title: `安装监考客户端 v${version}`,
    message: '请先将新版安装到“应用程序”',
    detail: `当前打开的是安装包或其他目录中的副本。安装后会替换“应用程序”中的旧版本并重新打开。\n\n请先完全退出其他监考客户端；正在考试时请稍后更新。\n\n当前文件：${app.getPath('exe')}`,
    buttons: ['安装并重新打开', '退出'], defaultId: 0, cancelId: 1,
  });
  if (choice.response !== 0) { app.quit(); return false; }
  try {
    if (await install(app) === 'busy') {
      await dialog.showMessageBox({ type: 'warning', title: '尚未完成安装',
        message: '新版尚未替换旧版，请完全退出旧客户端后再试',
        detail: '请使用菜单“退出”或 Command-Q 完全退出其他监考客户端，然后重新打开安装包中的新版。',
        buttons: ['退出'], defaultId: 0 });
    }
  } catch (error) {
    writeStartupDiagnostic(app, 'mac-install', String(error));
    dialog.showErrorBox('无法自动完成安装', `${error instanceof Error ? error.message : String(error)}\n请完全退出旧客户端，并检查“应用程序”目录的写入权限。`);
  }
  app.quit();
  return false;
}
