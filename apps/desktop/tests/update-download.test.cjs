const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { mkdtemp, writeFile, readdir, rm, truncate } = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

function fixture(payload, options = {}) {
  const sessions = []; let downloads = 0, cancellations = 0;
  const electron = { session: { fromPartition: name => {
    const instance = new EventEmitter(); sessions.push(name);
    instance.webRequest = { onBeforeRequest: callback => { instance.filter = callback; } };
    instance.downloadURL = url => {
      downloads++;
      queueMicrotask(async () => {
        const candidate = new EventEmitter(); let filename;
        candidate.getURLChain = () => options.redirect ? [url, 'https://other.example.org/installer.dmg'] : [url];
        candidate.getTotalBytes = () => payload.length;
        candidate.getReceivedBytes = () => options.receivedBytes ?? payload.length;
        candidate.setSavePath = value => { filename = value; };
        candidate.cancel = () => { cancellations++; };
        instance.emit('will-download', { preventDefault() {} }, candidate);
        if (!filename) return;
        await writeFile(filename, payload);
        candidate.emit('updated', {}, 'progressing');
        candidate.emit('done', {}, 'completed');
      });
    };
    return instance;
  } } };
  const module = { exports: {} };
  const filename = path.resolve(__dirname, '../dist/main/update-download.js');
  const dependency = createRequire(filename);
  new Function('require', 'module', 'exports', readFileSync(filename, 'utf8'))(name => name === 'electron' ? electron : dependency(name), module, module.exports);
  return { ...module.exports, sessions, downloads: () => downloads, cancellations: () => cancellations };
}
function descriptor(payload) {
  return { url: '/api/desktop/releases/files/00000000-0000-4000-8000-000000000000.dmg', size: payload.length, sha512: createHash('sha512').update(payload).digest('base64') };
}
test('Mac downloads verify the full package before opening it and reuse only an intact cached file', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mac-update-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(2048, 1), file = { ...descriptor(bytes), size: 4096 }, f = fixture(bytes), progress = [];
  const saved = await f.downloadMacInstaller(file, 'https://legacy-proctor.example.test', root, value => progress.push(value));
  assert.equal(await f.matchesUpdateFile(saved, { ...file, size: 1 }), true); assert.equal(progress.at(-1), 100);
  assert.equal(await f.downloadMacInstaller(file, 'https://legacy-proctor.example.test', root, () => {}), saved); assert.equal(f.downloads(), 1);
  await writeFile(saved, Buffer.alloc(bytes.length, 2));
  assert.equal(await f.matchesUpdateFile(saved, file), false);
  await f.downloadMacInstaller(file, 'https://legacy-proctor.example.test', root, () => {}); assert.equal(f.downloads(), 2);
  assert.notEqual(f.sessions[0], f.sessions[1]);
});
test('Mac packages with changed content, redirected URLs or oversized responses never survive as usable installers', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mac-update-reject-')); t.after(() => rm(root, { recursive: true, force: true }));
  const file = descriptor(Buffer.alloc(2048, 1));
  for (const f of [fixture(Buffer.alloc(2048, 2)), fixture(Buffer.alloc(4096)), fixture(Buffer.alloc(2048, 1), { redirect: true })]) {
    await assert.rejects(f.downloadMacInstaller(file, 'https://legacy-proctor.example.test', root, () => {}));
    assert.deepEqual(await readdir(root), []);
  }
});

test('the independent installer limit still applies to received bytes and cached files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'update-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(2048);
  const file = descriptor(bytes);
  const beyondLimit = 1024 ** 3 + 1;
  const f = fixture(bytes, { receivedBytes: beyondLimit });
  await assert.rejects(f.downloadMacInstaller(file, 'https://legacy-proctor.example.test', root, () => {}), /1 GiB/);
  assert.equal(f.cancellations(), 1);
  assert.deepEqual(await readdir(root), []);
  const sparse = path.join(root, 'cached.dmg');
  await writeFile(sparse, bytes);
  await truncate(sparse, beyondLimit);
  assert.equal(await f.matchesUpdateFile(sparse, file), false);

  const network = { webRequest: { onBeforeRequest() {}, onHeadersReceived() {} } };
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  const updater = {
    netSession: network,
    httpExecutor: { createRequest(_options, callback) { callback(response); } },
    async downloadUpdate(cancel) {
      this.httpExecutor.createRequest({}, () => {});
      response.emit('data', { length: beyondLimit });
      assert.equal(cancel.cancelled, true);
      return [];
    },
  };
  await assert.rejects(f.downloadWindowsInstaller(updater, { ...file, url: file.url.replace('.dmg', '.exe') }, 'https://legacy-proctor.example.test', () => {}), /1 GiB/);
});
