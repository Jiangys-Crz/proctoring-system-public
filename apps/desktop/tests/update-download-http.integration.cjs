// Run the built desktop's Electron binary with this file as the application.
// Exercises Chromium networking and the real NSIS downloader without launching any installer.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { NsisUpdater } = require('electron-updater');
const { downloadMacInstaller, downloadWindowsInstaller } = require('../dist/main/update-download');

const directory = mkdtempSync(path.join(os.tmpdir(), 'electron-update-http-'));
app.setPath('userData', directory);
const payload = Buffer.alloc(164_375, 0x63);
const digest = createHash('sha512').update(payload).digest('base64');
const files = new Map();
let release;
let requests = 0;
const server = http.createServer((req, res) => {
  const file = files.get(req.url);
  if (file) {
    requests++;
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' };
    if (file.knownLength) headers['Content-Length'] = file.body.length;
    res.writeHead(200, headers);
    res.write(file.body.subarray(0, 5000));
    setTimeout(() => res.end(file.body.subarray(5000)), 30);
  } else if (new URL(req.url, 'http://localhost').pathname.endsWith('.yml')) {
    res.end(JSON.stringify(release));
  } else {
    res.writeHead(404).end();
  }
});
function descriptor(extension, size, corrupt = false, knownLength = false) {
  const url = '/api/desktop/releases/files/' + randomUUID() + '.' + extension;
  files.set(url, { body: corrupt ? Buffer.from(payload).fill(0, 0, 1) : payload, knownLength });
  return { url, sha512: digest, size };
}
async function check() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const macDir = path.join(directory, 'mac');
  for (const hint of [undefined, 33, 1024 ** 3 + 1]) {
    const file = descriptor('dmg', hint, false, hint === 33);
    const saved = await downloadMacInstaller(file, origin, macDir, () => {});
    assert.deepEqual(await readFile(saved), payload);
    const previous = requests;
    assert.equal(await downloadMacInstaller({ ...file, size: 7 }, origin, macDir, () => {}), saved);
    assert.equal(requests, previous);
  }
  await assert.rejects(downloadMacInstaller(descriptor('dmg', 33, true), origin, macDir, () => {}), /校验/);

  for (const mode of ['missing', 'different', 'bad-hash', 'bad-signature']) {
    const cache = path.join(directory, mode);
    await mkdir(cache);
    const file = descriptor('exe', mode === 'missing' ? undefined : 33, mode === 'bad-hash', mode === 'different');
    const feedFile = mode === 'different' ? { ...file, size: 90_001 } : file;
    release = { version: '99.0.0', files: [feedFile], path: file.url, sha512: file.sha512, releaseDate: new Date().toISOString() };
    const updater = new NsisUpdater({ provider: 'generic', url: origin + '/feed/' });
    updater.forceDevUpdateConfig = true;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableDifferentialDownload = true;
    updater.disableWebInstaller = true;
    updater.logger = null;
    updater.on('error', () => {});
    // Keep the real cache and signature acceptance workflow local to this test.
    Object.defineProperty(updater.app, 'baseCachePath', { value: cache });
    const updateConfigPath = path.join(cache, 'update.yml');
    updater.updateConfigPath = updateConfigPath;
    await writeFile(updateConfigPath, JSON.stringify({ provider: 'generic', url: origin + '/feed/', updaterCacheDirName: 'installer', publisherName: ['QA Publisher'] }));
    let checkedSignature = false;
    updater.verifyUpdateCodeSignature = async (publishers, filename) => {
      assert.deepEqual(publishers, ['QA Publisher']);
      assert.deepEqual(await readFile(filename), payload);
      checkedSignature = true;
      return mode === 'bad-signature' ? 'invalid signature fixture' : null;
    };
    const metadata = await updater.checkForUpdates();
    assert.equal(metadata.isUpdateAvailable, true);
    const progress = [];
    const transfer = () => downloadWindowsInstaller(updater, file, origin, percent => progress.push(percent));
    if (mode === 'bad-hash') {
      await assert.rejects(transfer(), /checksum|sha512|校验/i);
      assert.equal(checkedSignature, false);
    } else if (mode === 'bad-signature') {
      await assert.rejects(transfer(), /not signed|signature/i);
      assert.ok(checkedSignature);
    } else {
      await transfer();
      assert.ok(checkedSignature);
      const previous = requests;
      await downloadWindowsInstaller(updater, { ...file, size: 12 }, origin, () => {});
      assert.equal(requests, previous);
      assert.ok(progress.length > 0);
    }
  }
  console.log('Chunked Mac and NSIS downloads, absent/different sizes, SHA-512, cache and signature checks passed.');
}
app.whenReady().then(check).catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.closeAllConnections?.();
  server.close();
  await rm(directory, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
