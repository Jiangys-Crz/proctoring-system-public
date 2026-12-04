const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, promises: fs } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const run = require('node:util').promisify(execFile);

test('native updater verifies streamed bytes and cached installers by SHA-512', async (t) => {
  if (process.platform !== 'darwin') return t.skip('requires the macOS native HTTP backend');
  const include = [
    process.env.PROCTOR_TEST_JSON_INCLUDE,
    ...['unified', 'public'].map(channel => path.resolve(__dirname, '../../build/wx-mac', channel, process.arch, '_deps/nlohmann_json-src/include')),
    '/opt/homebrew/include', '/usr/local/include',
  ].find(dir => dir && existsSync(path.join(dir, 'nlohmann/json.hpp')));
  if (!include) return t.skip('set PROCTOR_TEST_JSON_INCLUDE to the nlohmann/json include directory');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'native-update-integrity-'));
  const payload = Buffer.alloc(220_013, 0xa9);
  const digest = createHash('sha512').update(payload).digest('base64');
  const damaged = Buffer.from(payload);
  damaged[0] ^= 1;
  const server = http.createServer((req, res) => {
    const content = req.url === '/damaged' ? damaged : req.url === '/truncated' ? payload.subarray(0, 1024) : payload;
    if (req.url === '/with-header') res.setHeader('Content-Length', content.length);
    res.write(content.subarray(0, 256));
    res.end(content.subarray(256));
  });
  try {
    const source = path.join(directory, 'test.cpp');
    const binary = path.join(directory, 'test-updater');
    const src = path.resolve(__dirname, '../src');
    await fs.writeFile(source, `
      #include "bridge_update.cpp"
      #include <cassert>
      #include <fstream>
      using namespace proctor;
      using namespace proctor::bridge_detail;
      int main(int argc, char** argv) {
        assert(argc == 4);
        const std::string origin(argv[1]), hash(argv[2]);
        const fs::path saved(argv[3]);
        std::atomic<bool> stopped(false);
        Json manifest = {{"url", "/api/desktop/releases/files/00000000-0000-4000-8000-000000000000.dmg"}, {"sha512", hash}};
        assert(ValidateUpdateFile(manifest, origin).sizeHint == 0);
        for (const Json& hint : {Json(-1), Json(0), Json("invalid"), Json(nullptr)}) {
          manifest["size"] = hint;
          assert(ValidateUpdateFile(manifest, origin).sizeHint == 0);
        }
        const auto download = [&](std::string route, std::uint64_t hint) {
          DownloadVerified(ParseHttpUrl(origin + route), hint, hash, saved, [](double p) { assert(p >= 0 && p <= 99); }, stopped);
        };
        for (const auto hint : {0ULL, 1ULL, 800000ULL}) {
          manifest["size"] = hint;
          download("/chunked", ValidateUpdateFile(manifest, origin).sizeHint);
          assert(MatchesUpdateFile(saved, hash, stopped));
        }
        download("/with-header", 5);
        assert(MatchesUpdateFile(saved, hash, stopped));
        for (auto route : {"/damaged", "/truncated"}) {
          bool rejected = false;
          try { download(route, 0); } catch (const NetworkFailure&) { rejected = true; }
          assert(rejected);
          assert(!MatchesUpdateFile(saved, hash, stopped));
        }
        return 0;
      }`);
    await run('clang++', ['-std=c++20', '-fobjc-arc', '-Wno-deprecated-declarations', '-I', src, '-I', include,
      source, path.resolve(__dirname, '../mac/bridge_http.mm'), '-framework', 'Foundation', '-framework', 'Security',
      '-lcurl', '-o', binary]);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    await run(binary, [origin, digest, path.join(directory, 'installer.dmg')], { timeout: 60_000 });
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { force: true, recursive: true });
  }
});
