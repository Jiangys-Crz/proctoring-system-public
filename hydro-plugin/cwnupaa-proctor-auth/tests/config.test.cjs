const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const Module = require('node:module');

// The integration cases use Hydro's actual setting registry, without starting
// Hydro or connecting to MongoDB. Use either a source checkout or an installed
// hydrooj package, with that installation's dependencies available.
const hydroSourceRoot = process.env.HYDRO_SOURCE_ROOT
  ? path.resolve(process.env.HYDRO_SOURCE_ROOT)
  : path.resolve(__dirname, '../../../../Hydro-master');
const hydroRoot = process.env.HYDRO_PACKAGE_ROOT
  ? path.resolve(process.env.HYDRO_PACKAGE_ROOT)
  : path.join(hydroSourceRoot, 'packages/hydrooj');
if (!fs.existsSync(path.join(hydroRoot, 'src/model/setting.ts'))) {
  throw new Error('Set HYDRO_SOURCE_ROOT to a Hydro checkout, or HYDRO_PACKAGE_ROOT to an installed hydrooj package, with dependencies installed.');
}
const hydroRequire = createRequire(path.join(hydroRoot, 'package.json'));
hydroRequire('@hydrooj/register');


const {
  DEFAULT_API_KEY, PROCTOR_API_KEY_SETTING, resolveProctorApiKey,
} = require('../config.ts');

const apiKey = 'fixture-legacy-key';

global.Hydro = { model: {}, locales: {}, module: {}, script: {}, ui: {} };
const nativeSettings = hydroRequire('./src/model/setting.ts');
const nativeTypes = hydroRequire('@hydrooj/framework/validator').Types;
const systemCache = {};
const modelCalls = [];
class ValidationError extends Error {}
class ForbiddenError extends Error {}
class BadRequestError extends Error {}
class NotFoundError extends Error {}
const sideEffectModel = (name) => new Proxy(name === 'problem' ? { PROJECTION_PUBLIC: ['domainId', 'docId', 'title'] } : {}, {
  get: (_target, method) => name === 'problem' && method === 'PROJECTION_PUBLIC' ? ['domainId', 'docId', 'title'] : (...args) => {
    if (name === 'database' && method === 'collection'
      && args[0] === 'cwnupaa.proctor.browser.account') {
      return { createIndex: async () => 'fixture-index' };
    }
    // Registering a collection handle has no data side effects. Any actual
    // read/write still goes through the strict model-access guard below.
    if (name === 'database' && method === 'collection') return sideEffectModel(args[0]);
    modelCalls.push({ name, method, args });
    if (name === 'cwnupaa.proctor.browser.contest' && method === 'updateOne') return Promise.resolve();
    throw new Error(`Unexpected model access: ${name}.${String(method)}`);
  },
});
const hydroMock = {
  Context: class {},
  Handler: class {},
  Service: class { constructor(ctx) { this.ctx = ctx; } },
  Schema: hydroRequire('schemastery'),
  SettingModel: nativeSettings,
  SystemModel: { get: (key) => systemCache[key] },
  DomainModel: sideEffectModel('domain'),
  UserModel: sideEffectModel('user'),
  ProblemModel: sideEffectModel('problem'),
  RecordModel: sideEffectModel('record'),
  ContestModel: { RULES: { acm: {} }, get: async () => ({ rule: 'acm' }) },
  StorageModel: sideEffectModel('storage'),
  db: sideEffectModel('database'),
  PERM: { PERM_ALL: 0n },
  PRIV: { PRIV_NONE: 0 },
  STATUS_TEXTS: {},
  getAlphabeticId: (index) => String.fromCharCode(65 + index),
  param: () => () => undefined,
  Types: nativeTypes,
  ValidationError,
  ForbiddenError,
  CreateError: (_name, BaseError) => class extends BaseError {},
  BadRequestError,
  NotFoundError,
};
const originalLoad = Module._load;
let plugin;
try {
  Module._load = function (request, parent, isMain) {
    if (request === 'hydrooj') return hydroMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  plugin = require('../index.ts');
} finally {
  Module._load = originalLoad;
}

function context() {
  const disposers = [];
  const handlers = new Map();
  const routes = new Map();
  const locales = {};
  const errors = [];
  return {
    disposers, handlers, routes, locales, errors,
    i18n: { load: (lang, messages) => { locales[lang] = { ...locales[lang], ...messages }; } },
    effect: (factory) => { disposers.push(factory()); },
    interval: () => {},
    on: (name, callback) => { handlers.set(name, callback); },
    Route: (_name, url, HandlerClass) => { routes.set(url, HandlerClass); },
    logger: { error: (error) => { errors.push(error); } },
    dispose: () => { for (const disposer of disposers.reverse()) if (typeof disposer === 'function') disposer(); },
  };
}

test('the system API-Key takes precedence while absent settings keep the legacy fallback', () => {
  assert.equal(resolveProctorApiKey(undefined, apiKey), apiKey);
  assert.equal(resolveProctorApiKey(null, apiKey), apiKey);
  assert.equal(resolveProctorApiKey('', apiKey), '');
  assert.equal(resolveProctorApiKey('fixture-saved-key', apiKey), 'fixture-saved-key');
});

test('Hydro registers only the native password field and removes it on disposal', () => {
  const ctx = context();
  const before = new Set(nativeSettings.SYSTEM_SETTINGS.map(setting => setting.key));
  try {
    plugin.registerProctorSystemSettings(ctx);
    const rows = nativeSettings.SYSTEM_SETTINGS.filter(setting => setting.key.startsWith('cwnupaaProctor.'));
    assert.deepEqual(rows.map(setting => setting.key), [PROCTOR_API_KEY_SETTING]);
    assert.equal(ctx.locales.zh.setting_cwnupaa_proctor, '考试监考平台');
    assert.equal(rows[0].type, 'password');
    assert.ok(rows[0].flag & nativeSettings.FLAG_SECRET);
    assert.equal(rows[0].value, '');
  } finally {
    ctx.dispose();
  }
  assert.deepEqual(new Set(nativeSettings.SYSTEM_SETTINGS.map(setting => setting.key)), before);
});

test('only the browser contest interface is registered and enable requires the current API key', async () => {
  const ctx = context();
  const contestId = '691000000000000000000001';
  const tid = { toString: () => contestId, toHexString: () => contestId };
  try {
    modelCalls.length = 0;
    const service = new plugin.default(ctx, { apiKey });
    assert.deepEqual([...ctx.routes.keys()], ['/api/proctor/browser-contest/:tid']);
    assert.deepEqual(modelCalls, []);
    const BrowserContest = ctx.routes.get('/api/proctor/browser-contest/:tid');
    async function enable(key) {
      const handler = new BrowserContest();
      handler.request = { headers: { 'x-proctor-api-key': key }, body: { action: 'enable' } };
      handler.response = {};
      await handler.post({ domainId: 'school' }, tid);
      return handler.response.body;
    }
    const authorizeDataRequest = key => service.authorizeServiceRequest({ request: { headers: { 'x-proctor-api-key': key } } });
    authorizeDataRequest(apiKey);
    assert.throws(() => authorizeDataRequest(undefined), ForbiddenError);
    assert.deepEqual(await enable(apiKey), { ok: true, data: { contestId } });
    systemCache[PROCTOR_API_KEY_SETTING] = 'fixture-saved-key';
    assert.throws(() => authorizeDataRequest(apiKey), ForbiddenError);
    authorizeDataRequest('fixture-saved-key');
    await assert.rejects(() => enable(apiKey), ForbiddenError);
    assert.equal((await enable('fixture-saved-key')).data.contestId, contestId);
    systemCache[PROCTOR_API_KEY_SETTING] = DEFAULT_API_KEY;
    assert.throws(() => authorizeDataRequest(DEFAULT_API_KEY), ForbiddenError);
    await assert.rejects(() => enable(DEFAULT_API_KEY), ForbiddenError);
    assert.deepEqual(modelCalls.map(call => [call.name, call.method, call.args[0]]), [
      ['cwnupaa.proctor.browser.contest', 'updateOne', { _id: 'school/' + contestId }],
      ['cwnupaa.proctor.browser.contest', 'updateOne', { _id: 'school/' + contestId }],
    ]);
  } finally {
    delete systemCache[PROCTOR_API_KEY_SETTING];
    ctx.dispose();
  }
});
