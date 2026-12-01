import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = join(dirname(fileURLToPath(import.meta.url)), '../native/windows-capture');
const digest = data => createHash('sha256').update(data).digest('hex');
const sourceHash = digest(await readFile(join(directory, 'screen.cpp')));
const architectures = { x64: 'x86_64-w64-mingw32-g++', ia32: 'i686-w64-mingw32-g++' };
const manifestFile = join(directory, 'artifacts.json');
// Regenerate with MinGW-w64 after changing screen.cpp. Normal builds only verify
// the small checked-in helpers, so offline packaging needs no new toolchain.
if (process.argv.includes('--rebuild')) {
  const binaries = {};
  for (const [arch, compiler] of Object.entries(architectures)) {
    const file = join(directory, arch, 'screen-capture.exe');
    await mkdir(dirname(file), { recursive: true });
    const result = spawnSync(compiler, ['-D_WIN32_WINNT=0x0601', '-Os', '-Wall', '-Wextra', '-Werror', '-std=c++11', '-nostdlib', '-static', `-Wl,--entry,${arch === 'ia32' ? '_' : ''}capture_entry`, '-fno-exceptions', '-fno-rtti',
      '-Wl,--no-insert-timestamp', '-Wl,--subsystem,console:6.1', '-s',
      join(directory, 'screen.cpp'), '-o', file, '-lgdiplus', '-lgdi32', '-lole32', '-luuid', '-ldwmapi', '-ld3d9', '-luser32', '-lshell32', '-lkernel32', '-lmsvcrt-os', '-lgcc'], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Windows ${arch} 屏幕采集组件构建失败`);
    binaries[arch] = digest(await readFile(file));
  }
  await writeFile(manifestFile, JSON.stringify({ sourceHash, binaries }, null, 2) + '\n');
}
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
if (manifest.sourceHash !== sourceHash) throw new Error('屏幕采集源码已变化，请重新构建 Windows 屏幕采集组件');
for (const arch of Object.keys(architectures)) {
  if (digest(await readFile(join(directory, arch, 'screen-capture.exe'))) !== manifest.binaries[arch]) {
    throw new Error(`Windows ${arch} 屏幕采集组件缺失或校验失败`);
  }
}
