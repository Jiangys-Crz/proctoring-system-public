'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const languages = require('./languages.json');
const settings = require('./judge.json');

const dataRoot = '/judge-data';
const jobPrefix = 'run-';
const maxRequestBytes = 72 * 1024 * 1024;
const normalName = /^[^\\/:\u0000-\u001f\u007f]+$/;
const sandboxHost = new URL(settings.sandbox_host);
const token = process.env.NATIVE_JUDGE_TOKEN || '';
const validToken = /^[A-Za-z0-9_-]{43,128}$/;
if ((token || process.env.NATIVE_JUDGE_REQUIRE_TOKEN === '1') && !validToken.test(token)) {
  throw new Error('NATIVE_JUDGE_TOKEN must be a 43–128 character Base64URL or hex secret');
}
const hashToken = value => createHash('sha256').update(value).digest();
const tokenHash = token ? hashToken(token) : null;

function authorized(request) {
  if (!tokenHash) return true;
  const header = request.headers.authorization;
  const supplied = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(header);
  return Boolean(supplied && timingSafeEqual(hashToken(supplied[1]), tokenHash));
}

function safeName(name) {
  return typeof name === 'string' && Buffer.byteLength(name) <= 255 && name.split('/').every(segment =>
    normalName.test(segment) && segment !== '.' && segment !== '..' && !['etags', 'lastUsage'].includes(segment));
}

// The judge and execution service share only this volume. Sandboxed programs
// see a new isolated root with their explicitly supplied input files.
const testlibName = '@hydrooj/hydrojudge/vendor/testlib/testlib.h';
const target = path.join(dataRoot, testlibName);
fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
fs.copyFileSync(require.resolve(testlibName), target);
for (const entry of fs.readdirSync(dataRoot, { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name.startsWith(jobPrefix)) fs.rmSync(path.join(dataRoot, entry.name), { recursive: true, force: true });
}
process.chdir(dataRoot);
require('@hydrooj/register');
const { JudgeTask } = require('@hydrooj/hydrojudge/src/task.ts');
const { STATUS_TEXTS } = require('@hydrooj/common');

async function sandboxReady() {
  const response = await fetch(new URL('/config', sandboxHost), { signal: AbortSignal.timeout(2000) });
  if (!response.ok) return false;
  const config = await response.json();
  return config.fixSymlinkEscape === true && config.runnerConfig?.seccomp === true && [1, 2].includes(config.runnerConfig.cgroupType)
    && config.runnerConfig.cgroupControllers?.includes('memory') && config.runnerConfig.cgroupControllers?.includes('pids');
}

const aliases = new Map(Object.entries(languages).flatMap(([id, profile]) => profile.aliases.map(alias => [alias, id])));
function getLanguage(id, required = true) {
  const key = aliases.get(id.toLowerCase()) || id;
  if (Object.hasOwn(languages, key)) return { key, ...languages[key] };
  if (required) throw new Error('Unsupported judge language');
  return null;
}

async function readPayload(request) {
  if (+request.headers['content-length'] > maxRequestBytes) throw new Error('Body too large');
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxRequestBytes) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  if (typeof payload.id !== 'string' || typeof payload.lang !== 'string' || typeof payload.code !== 'string' || payload.code.length > 524288
    || !payload.config || typeof payload.config !== 'object' || !Array.isArray(payload.files) || payload.files.length > 1500) throw new Error('Invalid submission');
  return payload;
}

async function evaluate({ id, lang, code, config, files }) {
  if (!['objective', 'submit_answer'].includes(config.type) && !getLanguage(lang, false)) {
    return { status: 31, statusText: 'Unsupported language', score: 0, time: 0, memory: 0, testCases: [], subtasks: {} };
  }
  if (!['objective'].includes(config.type) && !await sandboxReady()) throw new Error('Sandbox unavailable');
  if (config.type === 'remote_judge') return { status: 31, statusText: 'Unsupported problem type', score: 0, time: 0, memory: 0, testCases: [], subtasks: {} };
  const folder = await mkdtemp(path.join(dataRoot, jobPrefix));
  const testCases = [];
  let result;
  try {
    await writeFile(path.join(folder, 'etags'), '{}');
    for (const file of files) {
      if (!safeName(file.name) || typeof file.content !== 'string') throw new Error('Invalid testdata filename');
      const targetPath = path.join(folder, file.name);
      await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeFile(targetPath, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: 0o600 });
    }
    // Keep the upstream judging flow; the adapter replaces its database and
    // storage callbacks with the immutable task payload supplied by Proctor.
    const session = {
      config: { detail: 'case', host: 'proctor', trusted: false },
      getLang: getLanguage,
      cacheOpen: async () => folder,
      async fetchFile() { throw new Error('References outside the problem package are unavailable'); },
      async postFile() { throw new Error('Judge outputs cannot be uploaded'); },
      getReporter() {
        return {
          next(payload) {
            if (payload.case) testCases.push(payload.case);
            if (Array.isArray(payload.cases)) testCases.push(...payload.cases);
          },
          end(payload) { result = payload; },
        };
      },
    };
    await new JudgeTask(session, { rid: id, domainId: 'proctor', source: folder, uid: 0, pid: 0, lang, code, type: 'judge', meta: {}, config: { ...config, detail: 'case' },
      trusted: false, data: [] }).handle();
    if (!result || typeof result.status !== 'number' || result.status === 8) throw new Error('Judge could not execute the submission');
    const cases = testCases.map(({ id, subtaskId, status, score, time, memory, message }) => ({
      id: Number.isInteger(id) ? id : undefined, subtaskId: Number.isInteger(subtaskId) ? subtaskId : undefined,
      status, score, time: time || 0, memory: memory || 0,
      ...(config.type === 'objective' && typeof message === 'string' ? { message } : {}),
    }));
    return { status: result.status, statusText: STATUS_TEXTS[result.status] || 'Judge Error',
      score: result.score || 0, time: Math.round(result.time || 0), memory: Math.round(result.memory || 0),
      testCases: cases, subtasks: result.subtasks || {} };
  } finally { await rm(folder, { recursive: true, force: true }); }
}

let busy = false;
const server = http.createServer({ requestTimeout: tokenHash ? 120_000 : 30_000, headersTimeout: 10_000 }, async (request, response) => {
  const json = (status, payload) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(payload));
  };
  const health = request.method === 'GET' && request.url === '/health';
  const judge = request.method === 'POST' && request.url === '/judge';
  if (!health && !judge) return json(404, { error: 'Not found' });
  if (!authorized(request)) {
    response.setHeader('WWW-Authenticate', 'Bearer');
    response.setHeader('Connection', 'close');
    return json(401, { error: 'Unauthorized' });
  }
  if (health) {
    const ready = await sandboxReady().catch(() => false);
    return json(ready ? 200 : 503, { ready });
  }
  if (busy) return json(503, { error: 'Judge is busy' });
  busy = true;
  try {
    const payload = await readPayload(request);
    return json(200, await evaluate(payload));
  } catch (error) {
    console.error('Judge request failed', error.message);
    return json(503, { error: 'Judge unavailable' });
  } finally { busy = false; }
});

server.listen(4037, '0.0.0.0');
