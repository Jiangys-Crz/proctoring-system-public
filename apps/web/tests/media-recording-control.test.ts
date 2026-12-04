import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMediaRecordingControl } from '../src/lib/media-recording-control';

const channel = 'DESKTOP_SCREEN';
const name = 'live/candidate-session_DESKTOP_SCREEN';
const recordPath = (mode: string) => `/live-recordings/%path/${mode}/%Y-%m-%d_%H-%M-%S-%f`;

test('recording configuration keeps an exact path and changes only the native recording fields', async () => {
  let config: { name: string; record: boolean; recordPath: string } | undefined;
  const writes: { method: string; path: string; body: unknown }[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'private-token', fetch: async (url, init) => {
    const { pathname } = new URL(String(url));
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer private-token');
    assert.equal(init?.redirect, 'error');
    assert.ok(pathname.endsWith(`/${name}`));
    if (init?.method === 'GET') return config ? Response.json(config) : Response.json({ status: 'error', error: 'path configuration not found' }, { status: 404 });
    const method = init?.method ?? '';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    writes.push({ method, path: pathname, body });
    if (method === 'DELETE') config = undefined;
    else config = { name, ...body };
    return Response.json({ status: 'ok' });
  } });
  await manager.setLiveRecording('candidate-session', channel, '000');
  await manager.setLiveRecording('candidate-session', channel, '101');
  await manager.setLiveRecording('candidate-session', channel, '101');
  await manager.setLiveRecording('candidate-session', channel, '110');
  await manager.setLiveRecording('candidate-session', channel, '000');
  await manager.removeLiveRecordingPath('candidate-session', channel);
  assert.deepEqual(writes, [
    { method: 'POST', path: `/v3/config/paths/add/${name}`, body: { record: true, recordPath: recordPath('101'), recordSegmentDuration: '10s' } },
    { method: 'PATCH', path: `/v3/config/paths/patch/${name}`, body: { record: true, recordPath: recordPath('110'), recordSegmentDuration: '10s' } },
    { method: 'PATCH', path: `/v3/config/paths/patch/${name}`, body: { record: false, recordPath: recordPath('000'), recordSegmentDuration: '10s' } },
    { method: 'DELETE', path: `/v3/config/paths/delete/${name}`, body: null },
  ]);
  await assert.rejects(manager.setLiveRecording('test_sample', channel, '100'), /路径无效/);
  await assert.rejects(manager.setLiveRecording('../sample', channel, '100'), /参数不正确/);
});

test('a generic HTTP success cannot confirm that recording has started', async () => {
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret',
    fetch: async () => new Response('proxy error page', { status: 200 }) });
  await assert.rejects(manager.setLiveRecording('candidate-session', channel, '100'));
});

test('an exact config created by another request is patched on add conflict', async () => {
  const methods: (string | undefined)[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async (_url, init) => {
    methods.push(init?.method);
    if (init?.method === 'GET') return Response.json({ name, record: false, recordPath: recordPath('000') });
    return init?.method === 'POST' ? new Response(null, { status: 400 }) : Response.json({ status: 'ok' });
  } });
  await manager.setLiveRecording('candidate-session', channel, '100');
  assert.deepEqual(methods, ['POST', 'GET', 'PATCH']);
});

test('600 simultaneous recording updates share duplicates, bound active control requests and order path removal', async () => {
  let active = 0, peak = 0, mobile = 0, peakMobile = 0, peakDesktop = 0;
  const events: string[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret',
    fetch: async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      events.push(`${init?.method} ${pathname}`);
      const phone = pathname.endsWith('_MOBILE_CAMERA');
      if (phone) mobile++;
      peak = Math.max(peak, ++active);
      peakMobile = Math.max(peakMobile, mobile);
      peakDesktop = Math.max(peakDesktop, active - mobile);
      await new Promise(resolve => setImmediate(resolve));
      if (phone) mobile--;
      active--;
      return init?.method === 'GET' ? Response.json({ status: 'error', error: 'path configuration not found' }, { status: 404 }) : Response.json({ status: 'ok' });
    } });
  const channels = ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA'] as const;
  const work = Array.from({ length: 600 }, (_, i) =>
    manager.setLiveRecording('session' + Math.floor(i / 3), channels[i % 3], '100'));
  work.push(manager.setLiveRecording('session0', channels[0], '100'));
  work.push(manager.removeLiveRecordingPath('session0', channels[0]));
  work.push(manager.setLiveRecording('session0', channels[0], '100'));
  await Promise.all(work);
  assert.equal(peak, 32);
  assert.equal(peakMobile, 16);
  assert.equal(peakDesktop, 16);
  assert.equal(events.filter(event => event.startsWith('POST ')).length, 601);
  const firstPath = '/live/session0_DESKTOP_SCREEN';
  assert.deepEqual(events.filter(event => event.endsWith(firstPath)).map(event => event.split(' ')[0]),
    ['POST', 'DELETE', 'POST']);
});

test('disconnecting a queued publisher frees its wait and an independent retry configures the same path once', async () => {
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const methods: string[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret',
    fetch: async (url, init) => {
      if (String(url).includes('/queued_')) methods.push(init?.method || '');
      await gate;
      return Response.json({ status: 'ok' });
    } });
  const active = Array.from({ length: 16 }, (_, i) => manager.setLiveRecording('busy' + i, channel, '100'));
  const controller = new AbortController();
  const disconnected = manager.setLiveRecording('queued', channel, '100', controller.signal);
  const retry = manager.setLiveRecording('queued', channel, '100', new AbortController().signal);
  controller.abort();
  await assert.rejects(disconnected, { name: 'AbortError' });
  assert.deepEqual(methods, []);
  unblock();
  await Promise.all([...active, retry]);
  assert.deepEqual(methods, ['POST']);
});

test('opt-out while first publish is being configured waits for the write and disables that same path', async () => {
  let entered!: () => void, finishAdd!: () => void, record = false;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { finishAdd = resolve; });
  const calls: string[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async (_url, init) => {
    calls.push(init?.method || 'GET');
    if (init?.method === 'POST') { entered(); await pending; record = true; }
    if (init?.method === 'GET') return Response.json({ name, record, recordPath: recordPath('100') });
    if (init?.method === 'PATCH') record = JSON.parse(String(init.body)).record;
    return Response.json({ status: 'ok' });
  } });
  const enable = manager.setLiveRecording('candidate-session', channel, '100');
  await started;
  assert.equal(manager.hasLiveRecordingPath('candidate-session', channel), true);
  const disable = manager.setLiveRecording('candidate-session', channel, '000');
  assert.deepEqual(calls, ['POST']);
  finishAdd();
  await Promise.all([enable, disable]);
  assert.equal(record, false);
  assert.deepEqual(calls, ['POST', 'GET', 'PATCH']);
});

test('alternating queued policies on one path count towards the total admission limit', async () => {
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async (_url, init) => {
    await gate;
    return init?.method === 'GET' ? Response.json({ status: 'error', error: 'path configuration not found' }, { status: 404 }) : Response.json({ status: 'ok' });
  } });
  const changes = Array.from({ length: 632 }, (_, i) => manager.setLiveRecording('busy', channel, i % 2 ? '000' : '100'));
  await assert.rejects(manager.setLiveRecording('other', channel, '100'), { code: 'PROCTOR_REQUEST_ADMISSION' });
  unblock();
  await Promise.all(changes);
  await manager.setLiveRecording('other', channel, '100');
});

test('inventory merges paginated runtime and configured exam paths, including inactive and unconfigured paths', async () => {
  const requests: string[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async url => {
    const { pathname, searchParams } = new URL(String(url));
    const page = searchParams.get('page');
    requests.push(`${pathname}:${page}`);
    if (pathname === '/v3/paths/list') {
      return Response.json({ pageCount: 2, items: page === '0' ? [
        { name, ready: true }, { name: 'live/test_sample_DESKTOP_SCREEN', ready: true },
      ] : [{ name: 'live/pending_MOBILE_CAMERA', ready: false }, { name: 'voice/abc_ADMIN', ready: true }] });
    }
    return Response.json({ pageCount: 1, items: [
      { name, record: true, recordPath: recordPath('100') },
      { name: 'live/disconnected_DESKTOP_CAMERA', record: true, recordPath: recordPath('011') },
      { name: 'live/manual_DESKTOP_CAMERA', record: true, recordPath: '/other/%path/%s' },
      { name: 'all_others', record: false, recordPath: recordPath('000') },
    ] });
  } });
  const paths = await manager.listLiveRecordingPaths();
  assert.deepEqual(Object.fromEntries(paths.map(row => [row.sessionId, row])), {
    'candidate-session': { sessionId: 'candidate-session', channel, ready: true, configured: true, mode: '100' },
    disconnected: { sessionId: 'disconnected', channel: 'DESKTOP_CAMERA', ready: false, configured: true, mode: '011' },
    pending: { sessionId: 'pending', channel: 'MOBILE_CAMERA', ready: false, configured: false, mode: '000' },
    manual: { sessionId: 'manual', channel: 'DESKTOP_CAMERA', ready: false, configured: true, mode: null },
  });
  assert.deepEqual(requests.sort(), ['/v3/config/paths/list:0', '/v3/paths/list:0', '/v3/paths/list:1']);
});

test('recording recovery checks the exact runtime path and rejects ambiguous or incomplete answers', async () => {
  let response: Response;
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async url => {
    assert.equal(new URL(String(url)).pathname, '/v3/paths/get/' + name);
    return response;
  } });
  const check = () => manager.getLiveRecordingPublisher('candidate-session', channel);
  const since = '2026-12-04T10:00:00Z';
  response = Response.json({ name, online: true, onlineTime: since, ready: true });
  assert.deepEqual(await check(), { ready: true, since });
  response = Response.json({ name, ready: true, readyTime: since });
  assert.deepEqual(await check(), { ready: true, since });
  response = Response.json({ status: 'error', error: 'path not found' }, { status: 404 });
  assert.deepEqual(await check(), { ready: false });
  for (const invalid of [Response.json({ name: 'other', ready: false }), Response.json({ name }),
    new Response(null, { status: 404 }), new Response(null, { status: 503 })]) {
    response = invalid; await assert.rejects(check());
  }
});

test('full-only uses a minute, evidence modes roll at ten seconds, and an old running recorder is left intact', async () => {
  let ready = true;
  let config = { name, record: true, recordPath: recordPath('100'), recordSegmentDuration: '10s' };
  const writes: string[] = [];
  const manager = createMediaRecordingControl({ base: () => 'http://media.test', token: () => 'secret', fetch: async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/v3/paths/get/' + name) return Response.json({ name, ready });
    if (init?.method === 'POST') return new Response(null, { status: 400 });
    if (init?.method === 'GET') return Response.json(config);
    assert.equal(pathname, '/v3/config/paths/patch/' + name);
    const patch = JSON.parse(String(init?.body));
    assert.equal('recordPartDuration' in patch, false);
    config = { ...config, ...patch }; writes.push(patch.recordSegmentDuration);
    return Response.json({ status: 'ok' });
  } });
  await manager.setLiveRecording('candidate-session', channel, '100');
  assert.deepEqual(writes, []);
  ready = false;
  await manager.setLiveRecording('candidate-session', channel, '100');
  ready = true;
  await manager.setLiveRecording('candidate-session', channel, '100');
  await manager.setLiveRecording('candidate-session', channel, '101');
  await manager.setLiveRecording('candidate-session', channel, '101');
  await manager.setLiveRecording('candidate-session', channel, '010');
  assert.deepEqual(writes, ['1m0s', '10s', '10s']);
});
