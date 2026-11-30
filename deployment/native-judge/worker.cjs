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
const maxRequestBytes = 84 * 1024 * 1024;
const maxActiveRequestBytes = 96 * 1024 * 1024;
const maxAnswerBytes = 8 * 1024 * 1024;
const maxBase64AnswerBytes = 4 * Math.ceil(maxAnswerBytes / 3);
const maxCacheBytes = 64 * 1024 * 1024;
const maxCachedRevisions = 24;
const revisions = new Map();
let cacheBytes = 0;

function cachedRevision(key) {
  const revision = revisions.get(key);
  if (revision) {
    revisions.delete(key);
    revisions.set(key, revision);
  }
  return revision;
}

function cacheRevision(key, revision) {
  const bytes = Buffer.byteLength(JSON.stringify(revision.config))
    + revision.files.reduce((sum, file) => sum + file.content.byteLength + Buffer.byteLength(file.name) + 128, 0);
  if (bytes > maxCacheBytes) return;
  const existing = revisions.get(key);
  if (existing) {
    cacheBytes -= existing.bytes;
    revisions.delete(key);
  }
  while (cacheBytes + bytes > maxCacheBytes || revisions.size >= maxCachedRevisions) {
    const [oldestKey, oldest] = revisions.entries().next().value;
    revisions.delete(oldestKey);
    cacheBytes -= oldest.bytes;
  }
  revisions.set(key, { ...revision, bytes });
  cacheBytes += bytes;
}

const normalName = /^[^\\/:\u0000-\u001f\u007f]+$/;
const sandboxHost = new URL(settings.sandbox_host);
const token = process.env.NATIVE_JUDGE_TOKEN || '';
const concurrencyPattern = /^(?:[1-9]|[12][0-9]|3[0-2])$/;
const configuredConcurrency = process.env.NATIVE_JUDGE_MAX_CONCURRENCY ?? '4';
if (!concurrencyPattern.test(configuredConcurrency)) {
  throw new Error('NATIVE_JUDGE_MAX_CONCURRENCY must be an integer between 1 and 32');
}
const maxConcurrency = Number(configuredConcurrency);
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
const testlibPackage = '@hydrooj/hydrojudge/vendor/testlib';
const testlibHeader = require.resolve(`${testlibPackage}/testlib.h`);
const bundledCheckers = path.join(path.dirname(testlibHeader), 'checkers');
const sharedTestlib = path.join(dataRoot, testlibPackage);
const sharedCheckers = path.join(sharedTestlib, 'checkers');
fs.mkdirSync(sharedCheckers, { recursive: true, mode: 0o700 });
fs.copyFileSync(testlibHeader, path.join(sharedTestlib, 'testlib.h'));
for (const name of fs.readdirSync(bundledCheckers)) {
  if (/^[a-z0-9]+\.cpp$/.test(name)) fs.copyFileSync(path.join(bundledCheckers, name), path.join(sharedCheckers, name));
}
const defaultChecker = 'proctorDefault';
const defaultCheckerSource = path.join(sharedCheckers, `${defaultChecker}.cpp`);
fs.copyFileSync(path.join(__dirname, 'testlib-default.cpp'), defaultCheckerSource);
for (const entry of fs.readdirSync(dataRoot, { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name.startsWith(jobPrefix)) fs.rmSync(path.join(dataRoot, entry.name), { recursive: true, force: true });
}
process.chdir(dataRoot);
require('@hydrooj/register');
const { JudgeTask } = require('@hydrooj/hydrojudge/src/task.ts');
const { default: compile } = require('@hydrooj/hydrojudge/src/compile.ts');
const { get: readSandboxFile } = require('@hydrooj/hydrojudge/src/sandbox.ts');
const { convertIniConfig, STATUS, STATUS_TEXTS } = require('@hydrooj/common');
const { yaml } = require('@hydrooj/utils');

async function probeSandbox() {
  const response = await fetch(new URL('/config', sandboxHost), { signal: AbortSignal.timeout(2000) });
  if (!response.ok) return false;
  const config = await response.json();
  return config.fixSymlinkEscape === true && config.runnerConfig?.seccomp === true && [1, 2].includes(config.runnerConfig.cgroupType)
    && config.runnerConfig.cgroupControllers?.includes('memory') && config.runnerConfig.cgroupControllers?.includes('pids');
}

let sandboxProbe;
function sandboxReady() {
  return sandboxProbe ??= probeSandbox().finally(() => { sandboxProbe = undefined; });
}

const aliases = new Map(Object.entries(languages).flatMap(([id, profile]) => profile.aliases.map(alias => [alias, id])));
function getLanguage(id, required = true) {
  const key = aliases.get(id.toLowerCase()) || id;
  if (Object.hasOwn(languages, key)) return { key, ...structuredClone(languages[key]) };
  if (required) throw new Error('Unsupported judge language');
  return null;
}

let defaultCheckerCompilation;
function compiledDefaultChecker() {
  if (defaultCheckerCompilation) return defaultCheckerCompilation;
  // The bundled comparator never uses revision-local extra files. Share its
  // compiled binary across jobs without sharing a sandbox process or workdir.
  defaultCheckerCompilation = (async () => {
    const compiled = await compile(getLanguage('cpp'), { src: defaultCheckerSource }, {
      'testlib.h': { src: path.join(sharedTestlib, 'testlib.h') },
    });
    try {
      const target = compiled._cacheable;
      const filename = path.join(sharedCheckers, 'proctor-default-executable');
      await readSandboxFile(compiled.copyIn[target].fileId, filename);
      return {
        execute: compiled.execute, copyIn: { [target]: { src: filename } },
        [Symbol.asyncDispose]: async () => {},
      };
    } finally { await compiled.clean(); }
  })().catch(error => {
    defaultCheckerCompilation = undefined;
    throw error;
  });
  return defaultCheckerCompilation;
}

async function readPayload(request) {
  const expected = Number(request.headers['content-length']);
  if (expected > maxRequestBytes) throw new Error('Body too large');
  // Fixed-length senders can fill a single buffer. Keep chunked support for
  // existing callers and reverse proxies that remove Content-Length.
  const buffer = Number.isSafeInteger(expected) && expected > 0 ? Buffer.allocUnsafe(expected) : null;
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    const end = length + chunk.length;
    if (end > (buffer?.length ?? maxRequestBytes)) throw new Error('Body too large');
    if (buffer) chunk.copy(buffer, length);
    else chunks.push(chunk);
    length = end;
  }
  if (buffer && length !== buffer.length) throw new Error('Incomplete body');
  const payload = JSON.parse((buffer ?? Buffer.concat(chunks, length)).toString());
  if (!payload || typeof payload.id !== 'string' || typeof payload.lang !== 'string' || typeof payload.code !== 'string'
    || payload.code.length > 524288 || (payload.revisionKey !== undefined
      && (typeof payload.revisionKey !== 'string' || !/^[a-f0-9]{64}$/.test(payload.revisionKey)))) throw new Error('Invalid submission');
  const { id, lang, code, answerFileBase64, revisionKey, config, files } = payload;
  let answerFile;
  if (answerFileBase64 !== undefined) {
    if (lang !== '_' || code !== '' || typeof answerFileBase64 !== 'string'
      || answerFileBase64.length > maxBase64AnswerBytes || answerFileBase64.length % 4
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(answerFileBase64)) throw new Error('Invalid answer file');
    answerFile = Buffer.from(answerFileBase64, 'base64');
    if (!answerFile.length || answerFile.length > maxAnswerBytes) throw new Error('Invalid answer file');
  }
  if (revisionKey && config === undefined && files === undefined) return { id, lang, code, answerFile, revisionKey };
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Array.isArray(files) || files.length > 1500) {
    throw new Error('Invalid submission');
  }
  const testdata = files.map(file => {
    if (!file || !safeName(file.name) || typeof file.content !== 'string') throw new Error('Invalid testdata filename');
    return { name: file.name, content: Buffer.from(file.content, 'base64') };
  });
  return { id, lang, code, answerFile, revisionKey, revision: { config, files: testdata } };
}

const configNames = ['config.yaml', 'config.yml', 'config.ini'];
function effectiveConfig(config, files) {
  // Hydro loads only the first existing name in this order. Consume the
  // selected file here so JudgeTask cannot reapply an unvalidated override.
  for (const name of configNames) {
    const file = files.find(item => item.name === name);
    if (!file) continue;
    const serialized = file.content.toString('utf8');
    const data = name === 'config.ini' ? convertIniConfig(serialized) : yaml.load(serialized);
    if (data != null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('Invalid problem configuration');
    return { ...config, ...data, detail: 'case' };
  }
  return { ...config, detail: 'case' };
}

function invalidSubmission(statusText) {
  return { status: STATUS.STATUS_FORMAT_ERROR, statusText, score: 0, time: 0, memory: 0, testCases: [], subtasks: {} };
}

async function prepareTestdata(folder, files) {
  await writeFile(path.join(folder, 'etags'), '{}');
  const directories = new Map();
  for (let offset = 0; offset < files.length; offset += 8) {
    const results = await Promise.allSettled(files.slice(offset, offset + 8).map(async file => {
      const target = path.join(folder, file.name);
      const directory = path.dirname(target);
      if (directory !== folder) {
        let ready = directories.get(directory);
        if (!ready) {
          ready = mkdir(directory, { recursive: true, mode: 0o700 });
          directories.set(directory, ready);
        }
        await ready;
      }
      await writeFile(target, file.content, { flag: 'wx', mode: 0o600 });
    }));
    // Let every write in this bounded batch settle before the caller removes the job directory.
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

async function evaluate({ id, lang, code, answerFile, config: declared, files }) {
  let config;
  try { config = effectiveConfig(declared, files); }
  catch { return invalidSubmission('Invalid problem configuration'); }
  const type = config.type || 'default';
  if (!['default', 'interactive', 'communication', 'objective', 'submit_answer'].includes(type)) {
    return invalidSubmission('Unsupported problem type');
  }
  if (type === 'communication') {
    config.num_processes ??= 2;
    if (!Number.isInteger(config.num_processes) || config.num_processes < 1 || config.num_processes > 32) {
      return invalidSubmission('Number of communication processes must be between 1 and 32');
    }
  }
  if (answerFile && type !== 'submit_answer') return invalidSubmission('Answer file is only valid for submit-answer problems');
  if (type === 'submit_answer' && config.subType === 'multi' && !answerFile) return invalidSubmission('A ZIP answer file is required');
  if (!['objective', 'submit_answer'].includes(type) && !getLanguage(lang, false)) return invalidSubmission('Unsupported language');
  if (config.checker_type && !['default', 'testlib'].includes(config.checker_type)
    || config.checker && config.checker_type !== 'testlib') return invalidSubmission('Only testlib checkers are supported');
  const comparesOutput = type === 'default' || type === 'submit_answer';
  if (comparesOutput) {
    config.checker_type = 'testlib';
    config.checker ||= defaultChecker;
  }
  config.type = type;
  if (type !== 'objective' && !await sandboxReady()) throw new Error('Sandbox unavailable');
  const job = await mkdtemp(path.join(dataRoot, jobPrefix));
  const folder = path.join(job, 'testdata');
  const answerPath = path.join(job, 'answer');
  const answerKey = 'submission-answer';
  const testCases = [];
  let result;
  try {
    await mkdir(folder, { mode: 0o700 });
    await prepareTestdata(folder, files.filter(file => !configNames.includes(file.name)));
    if (answerFile) await writeFile(answerPath, answerFile, { flag: 'wx', mode: 0o600 });
    // Keep the upstream judging flow; the adapter replaces its database and
    // storage callbacks with the immutable task payload supplied by Proctor.
    const session = {
      config: { detail: 'case', host: 'proctor', trusted: false },
      getLang: getLanguage,
      cacheOpen: async () => folder,
      async fetchFile(source, targets) {
        if (answerFile && source === null && Object.keys(targets).length === 1 && Object.hasOwn(targets, answerKey)) return answerPath;
        throw new Error('References outside the problem package are unavailable');
      },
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
    const task = new JudgeTask(session, { rid: id, domainId: 'proctor', source: folder, uid: 0, pid: 0, lang, code, type: 'judge', meta: {}, config: structuredClone(config),
      ...(answerFile && { files: { code: answerKey } }),
      trusted: false, data: [] });
    if (comparesOutput && config.checker === defaultChecker) task.compileCache.checker = await compiledDefaultChecker();
    await task.handle();
    if (!result || typeof result.status !== 'number' || result.status === 8) throw new Error('Judge could not execute the submission');
    const cases = testCases.map(({ id, subtaskId, status, score, time, memory, message }) => ({
      id: Number.isInteger(id) ? id : undefined, subtaskId: Number.isInteger(subtaskId) ? subtaskId : undefined,
      status, score, time: time || 0, memory: memory || 0,
      ...(config.type === 'objective' && typeof message === 'string' ? { message } : {}),
    }));
    return { status: result.status, statusText: STATUS_TEXTS[result.status] || 'Judge Error',
      score: result.score || 0, time: Math.round(result.time || 0), memory: Math.round(result.memory || 0),
      testCases: cases, subtasks: result.subtasks || {} };
  } finally { await rm(job, { recursive: true, force: true }); }
}

let activeSubmissions = 0;
let activeRequestBytes = 0;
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
    return json(ready ? 200 : 503, { ready, revisionCache: true, concurrentSubmissions: true,
      answerFileUpload: true, testlibComparatorsOnly: true, submissionLanguages: Object.keys(languages), maxConcurrency, activeSubmissions });
  }
  const requested = request.headers['x-proctor-judge-concurrency'];
  if (requested !== undefined && (typeof requested !== 'string' || !concurrencyPattern.test(requested))) {
    response.setHeader('Connection', 'close');
    return json(400, { error: 'Judge concurrency must be an integer between 1 and 32' });
  }
  const effectiveConcurrency = Math.min(maxConcurrency, requested === undefined ? 1 : Number(requested));
  const length = Number(request.headers['content-length']);
  if (length > maxRequestBytes) {
    response.setHeader('Connection', 'close');
    return json(413, { error: 'Body too large' });
  }
  // A chunked sender can use the full limit. Reserve its allowance before reading to bound concurrent JSON decodes.
  const reservedBytes = Number.isSafeInteger(length) && length >= 0 ? length : maxRequestBytes;
  if (activeSubmissions >= effectiveConcurrency || activeRequestBytes + reservedBytes > maxActiveRequestBytes) {
    response.setHeader('Retry-After', '1');
    response.setHeader('Connection', 'close');
    return json(429, { error: 'Judge is busy' });
  }
  activeSubmissions++;
  activeRequestBytes += reservedBytes;
  try {
    const { id, lang, code, answerFile, revisionKey, revision } = await readPayload(request);
    const assets = revision || cachedRevision(revisionKey);
    if (!assets) return json(428, { error: 'Problem revision is not cached' });
    const result = await evaluate({ id, lang, code, answerFile, ...assets });
    if (revision && revisionKey) cacheRevision(revisionKey, revision);
    return json(200, result);
  } catch (error) {
    console.error('Judge request failed', error.message);
    return json(503, { error: 'Judge unavailable' });
  } finally {
    activeSubmissions--;
    activeRequestBytes -= reservedBytes;
  }
});

server.listen(4037, '0.0.0.0');
