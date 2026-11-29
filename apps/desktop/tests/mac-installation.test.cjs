const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { ensureMacInstallation } = require('../dist/main/mac-installation');

function fixture(options = {}) {
  const messages = [], errors = []; let quits = 0, moves = 0;
  const app = { isPackaged: true, isInApplicationsFolder: () => false, getVersion: () => '1.0.11',
    getPath: () => '/Volumes/监考客户端/程序设计算法协会监考客户端.app/Contents/MacOS/客户端',
    quit: () => quits++, ...options.app };
  const dialog = { showMessageBox: async value => { messages.push(value); return { response: options.response || 0 }; },
    showErrorBox: (...value) => errors.push(value) };
  const install = async () => { moves++; return options.install ? options.install() : 'installed'; };
  return { app, dialog, install, messages, errors, quits: () => quits, moves: () => moves };
}
test('installed and development Mac apps start without moving or opening an installer prompt', async () => {
  for (const app of [{ isPackaged: false }, { isInApplicationsFolder: () => true },
    { getPath: key => key === 'home' ? '/Users/competitor' : '/Users/competitor/Applications/客户端.app/Contents/MacOS/客户端' }]) {
    const f = fixture({ app }); assert.equal(await ensureMacInstallation(f.app, f.dialog, f.install), true);
    assert.equal(f.moves(), 0); assert.equal(f.messages.length, 0);
  }
});
test('opening the new DMG installs before the instance lock and never activates an older running copy', async () => {
  const f = fixture();
  assert.equal(await ensureMacInstallation(f.app, f.dialog, f.install), false);
  assert.equal(f.moves(), 1); assert.equal(f.quits(), 1); assert.match(f.messages[0].title, /1\.0\.11/);
  const source = readFileSync(require.resolve('../src/main/bootstrap.ts'), 'utf8');
  assert(source.indexOf('ensureMacInstallation(app, dialog)') < source.indexOf('app.requestSingleInstanceLock()'));
  assert(source.indexOf("process.argv.includes('--proctor-version')") < source.indexOf('ensureMacInstallation(app, dialog)'));
});
test('cancelled installation, an active old copy and copy errors stop startup with actionable feedback', async () => {
  const cancelled = fixture({ response: 1 });
  assert.equal(await ensureMacInstallation(cancelled.app, cancelled.dialog, cancelled.install), false);
  assert.equal(cancelled.moves(), 0); assert.equal(cancelled.quits(), 1);
  const busy = fixture({ install: () => 'busy' });
  assert.equal(await ensureMacInstallation(busy.app, busy.dialog, busy.install), false);
  assert.match(busy.messages[1].message, /尚未替换/); assert.equal(busy.quits(), 1);
  const failed = fixture({ install: () => { throw Error('read-only volume'); }, app: {
    getPath: key => { if (key === 'userData') throw new Error('test logging disabled'); return '/Volumes/客户端.app/Contents/MacOS/客户端'; }
  } });
  assert.equal(await ensureMacInstallation(failed.app, failed.dialog, failed.install), false);
  assert.equal(failed.errors.length, 1); assert.equal(failed.quits(), 1);
});
