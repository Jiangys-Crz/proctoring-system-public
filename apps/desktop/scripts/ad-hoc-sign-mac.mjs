import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { verifyPackagedVersion } from './verify-packaged-version.mjs';

const require = createRequire(import.meta.url);
const { Arch } = require('electron-builder');

export default async function adHocSignMac(context) {
  verifyPackagedVersion(context);
  if (context.electronPlatformName !== 'darwin') return;
  const productName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  const architecture = context.arch === Arch.arm64 ? ['-arch', 'arm64', '-mmacosx-version-min=11.0']
    : context.arch === Arch.x64 ? ['-arch', 'x86_64', '-mmacosx-version-min=10.15'] : null;
  if (!architecture) throw new Error(`不支持的 macOS 安装组件架构 ${Arch[context.arch]}`);
  execFileSync('/usr/bin/xcrun', ['clang', ...architecture, '-O2', '-fobjc-arc', '-framework', 'AppKit', '-framework', 'Security',
    '-o', path.join(appPath, 'Contents/MacOS/proctor-install'), path.join(context.packager.projectDir, 'native/mac-install/install.m')], { stdio: 'inherit' });

  const identity = context.packager.platformSpecificBuildOptions.identity;
  if (identity && identity !== '-') return;
  const entitlementsPath = path.resolve(context.packager.projectDir, context.packager.platformSpecificBuildOptions.entitlements || 'entitlements.mac.plist');

  execFileSync(
    '/usr/bin/codesign',
    [
      '--force',
      '--deep',
      '--sign',
      '-',
      '--entitlements',
      entitlementsPath,
      appPath
    ],
    { stdio: 'inherit' }
  );
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
}
