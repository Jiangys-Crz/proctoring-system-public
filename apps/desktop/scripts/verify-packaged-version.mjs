import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve('electron-builder'));
const { Arch } = require('electron-builder');
const appBuilder = createRequire(builder.resolve('app-builder-lib'));
const { extractFile } = appBuilder('@electron/asar');

export function verifyPackagedBackend(config) {
  const expected = 'https://proctoring.example.org';
  const read = key => config.match(new RegExp(`^window\\.${key}\\s*=\\s*['"]([^'"]*)['"];`, 'm'))?.[1];
  if (read('PROCTOR_RELEASE_CHANNEL') !== 'public' ||
      ['PROCTOR_DEFAULT_SERVER_URL', 'PROCTOR_UPDATE_SERVER_URL', 'PROCTOR_PUBLIC_API_URL'].some(key => read(key) !== expected)) {
    throw new Error(`安装包必须使用统一后台 ${expected}。请重新生成客户端资源。`);
  }
}

function verifyWindowsImage(file, expected, arch) {
  const fd = openSync(file, 'r');
  try {
    const dosHeader = Buffer.alloc(64);
    const peHeader = Buffer.alloc(76);
    if (readSync(fd, dosHeader, 0, dosHeader.length, 0) !== dosHeader.length || dosHeader.toString('ascii', 0, 2) !== 'MZ'
      || readSync(fd, peHeader, 0, peHeader.length, dosHeader.readUInt32LE(60)) !== peHeader.length || peHeader.readUInt32LE(0) !== 0x4550
      || peHeader.readUInt16LE(20) < 52) throw new Error(`Windows PE 文件损坏：${file}`);
    if (peHeader.readUInt16LE(4) !== expected.machine || peHeader.readUInt16LE(24) !== expected.magic) {
      throw new Error(`Windows ${arch} 安装包包含其他架构的组件：${file}`);
    }
    const newerThanWin7 = (offset) => peHeader.readUInt16LE(offset) > 6
      || (peHeader.readUInt16LE(offset) === 6 && peHeader.readUInt16LE(offset + 2) > 1);
    // These PE fields are a minimum floor check. They cannot detect Win8+ APIs.
    if (newerThanWin7(64) || newerThanWin7(72)) throw new Error(`Windows 组件要求比 Win7 更新的系统版本：${file}`);
  } finally { closeSync(fd); }
}

function verifyWindowsPayload(context, archive, packaged, project) {
  const arch = Arch[context.arch];
  const expected = { ia32: { machine: 0x014c, magic: 0x10b }, x64: { machine: 0x8664, magic: 0x20b } }[arch];
  if (!expected) throw new Error(`不支持的 Windows 安装包架构：${arch}`);
  const electron = context.packager.info.framework.version;
  if (!/^22\./.test(electron) || electron !== project.devDependencies.electron) {
    throw new Error(`Win7 安装包要求使用项目锁定的 Electron 22 运行时，实际版本为 ${electron}`);
  }
  const files = [`${context.packager.appInfo.productFilename}.exe`, 'ffmpeg.dll', 'resources/ffmpeg/ffmpeg.exe',
    ...['token-probe', 'elevate-client', 'screen-control-guard', 'inventory-probe', 'screen-capture'].map(name => `resources/security/${name}.exe`)];
  for (const file of files) verifyWindowsImage(path.join(context.appOutDir, file), expected, arch);
  for (const name of ['icudtl.dat', 'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin']) {
    const info = statSync(path.join(context.appOutDir, name));
    if (!info.isFile() || !info.size) throw new Error(`Windows ${arch} 安装包运行文件无效：${name}`);
  }
  if (packaged.main !== 'dist/main/bootstrap.js') throw new Error('Windows 安装包缺少正确的启动入口');
  for (const entry of [packaged.main, 'dist/main/windows-admin-startup.js', 'dist/main/windows-elevation.js',
    'dist/preload/preload.js', 'dist/renderer/index.html', 'dist/renderer/renderer.js']) {
    if (!extractFile(archive, entry).length) throw new Error(`Windows ${arch} 安装包启动资源为空：${entry}`);
  }
}

export function verifyPackagedVersion(context) {
  const project = JSON.parse(readFileSync(path.join(context.packager.projectDir, 'package.json'), 'utf8'));
  const expected = project.version;
  const mac = context.electronPlatformName === 'darwin';
  const app = mac ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`) : context.appOutDir;
  const archive = path.join(app, mac ? 'Contents/Resources/app.asar' : 'resources/app.asar');
  const packaged = JSON.parse(extractFile(archive, 'package.json').toString('utf8'));
  if (context.packager.appInfo.version !== expected || packaged.version !== expected) {
    throw new Error(`打包版本不一致：源码 ${expected}，安装包 ${packaged.version}`);
  }
  verifyPackagedBackend(extractFile(archive, 'dist/renderer/config.js').toString('utf8'));
  if (context.electronPlatformName === 'win32') verifyWindowsPayload(context, archive, packaged, project);
  if (mac) for (const key of ['CFBundleVersion', 'CFBundleShortVersionString']) {
    const actual = execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
    if (actual !== expected) throw new Error(`Mac ${key} 版本 ${actual} 与源码 ${expected} 不一致`);
  }
  console.log(`Verified packaged ${context.electronPlatformName} version ${expected}`);
}
