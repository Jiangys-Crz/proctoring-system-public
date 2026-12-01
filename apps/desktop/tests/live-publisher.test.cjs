const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const renderer = fs.readFileSync(require.resolve('../src/renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

function rendererFunctions(names, globals) {
  const context = vm.createContext({ console, performance, ...globals });
  for (const name of names) {
    const start = renderer.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, name);
    const rest = renderer.slice(start);
    const next = rest.indexOf('\n}\n') + 2;
    vm.runInContext(rest.slice(0, next), context);
  }
  return context;
}

test('fullscreen recovery verifies new frames before handing off the live stream', async () => {
  const gate = deferred();
  const oldScreen = { id: 'old' }, newScreen = { id: 'new', getVideoTracks: () => [{ kind: 'video' }], getAudioTracks: () => [] };
  const events = [];
  const publisher = { stream: oldScreen, peer: { connectionState: 'connected', getSenders: () => [{ track: { kind: 'video' }, replaceTrack: async () => { events.push('replace-track'); } }] } };
  const state = { session: { id: 'session', status: 'LOCKED' }, monitoringGeneration: 7, screenStream: oldScreen, finishedScreenVisible: false, captureRecoveryBusy: false, captureRecoveryRetries: 1, whipPublishers: new Map([['DESKTOP_SCREEN', publisher]]) };
  const context = rendererFunctions(['recoverWindowModeCapture'], {
    state, window: {},
    captureScreen: async () => newScreen,
    waitForVideoFrame: () => gate.promise,
    attachScreenTrackWatchers: () => events.push('watch'),
    updateLocalPreviews: () => events.push('preview'),
    stopWhipChannel: async (channel) => { events.push(`stop-${channel}`); },
    stopStream: (stream) => { if (stream) events.push(`stop-${stream.id}`); },
    startRtmpStreams: async () => { events.push('publish'); },
    errorMessage: (error) => error.message
  });
  const recovering = context.recoverWindowModeCapture(7, 'session');
  await tick();
  assert.equal(state.screenStream, oldScreen);
  assert.deepEqual(events, []);
  gate.resolve();
  assert.equal(await recovering, true);
  assert.equal(state.screenStream, newScreen);
  assert.equal(publisher.stream, newScreen);
  assert.equal(state.captureRecoveryBusy, false);
  assert.equal(state.captureRecoveryRetries, 0);
  assert.deepEqual(events, ['watch', 'preview', 'replace-track', 'stop-old', 'publish']);
});

test('fullscreen recovery reconnects only the screen channel when track replacement fails', async () => {
  const oldScreen = { id: 'old' }, newScreen = { id: 'new', getVideoTracks: () => [{ kind: 'video' }], getAudioTracks: () => [] };
  const events = [];
  const publisher = { stream: oldScreen, peer: { connectionState: 'connected', getSenders: () => [{ track: { kind: 'video' }, replaceTrack: async () => { throw new Error('replace failed'); } }] } };
  const state = { session: { id: 'session', status: 'IN_EXAM' }, monitoringGeneration: 2, screenStream: oldScreen, finishedScreenVisible: false, captureRecoveryBusy: false, captureRecoveryRetries: 0, whipPublishers: new Map([['DESKTOP_SCREEN', publisher]]) };
  const context = rendererFunctions(['recoverWindowModeCapture'], {
    state, window: {}, captureScreen: async () => newScreen, waitForVideoFrame: async () => {},
    attachScreenTrackWatchers: () => {}, updateLocalPreviews: () => {},
    stopWhipChannel: async (channel) => events.push(channel), stopStream: () => {}, startRtmpStreams: async () => {},
    errorMessage: (error) => error.message
  });
  assert.equal(await context.recoverWindowModeCapture(2, 'session'), true);
  assert.deepEqual(events, ['DESKTOP_SCREEN']);
});

test('IndexedDB request success does not acknowledge a rolled-back alert transaction', async () => {
  const request = { result: 'saved' };
  const tx = { objectStore: () => ({ put: () => request }) };
  const context = rendererFunctions(['withAlertStore'], { openAlertDb: async () => ({ transaction: () => tx, close() {} }) });
  const saving = context.withAlertStore('readwrite', (store) => store.put({}));
  await tick();
  let complete = false;
  saving.then(() => { complete = true; }, () => {});
  request.onsuccess?.();
  await tick();
  assert.equal(complete, false);
  tx.error = new Error('quota exceeded');
  tx.onabort();
  await assert.rejects(saving, /quota exceeded/);
});

test('pending incidents retry with the original time and event ID after the session finishes', async () => {
  const pending = { id: 'incident', serverUrl: 'https://exam.test', sessionToken: 'original', payload: {
    sessionId: 'a', type: 'SCREEN_SWITCH', eventId: 'event-1', occurredAt: '2026-09-30T10:00:00.000Z'
  } };
  const calls = [];
  const pendingAlertReports = new Map([[pending.id, pending]]);
  const context = rendererFunctions(['sendPendingAlert', 'flushPendingAlerts'], {
    state: { session: { id: 'a', status: 'FINISHED' }, sessionToken: 'renewed', serverUrl: pending.serverUrl },
    pendingAlertReports, alertRequests: new Set(), lastAlertReports: new Map(), AbortController,
    window: { setTimeout, clearTimeout },
    withAlertStore: async (mode) => mode === 'readonly' ? [pending] : undefined,
    fetchJsonFromRenderer: async (_path, request) => { calls.push(request); if (calls.length === 1) throw new Error('response lost'); }
  });
  await context.flushPendingAlerts();
  await context.flushPendingAlerts();
  assert.equal(calls.length, 1, 'a failed event waits for its backoff deadline');
  await context.flushPendingAlerts(true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  assert.equal(JSON.parse(calls[1].body).eventId, 'event-1');
  assert.equal(calls[1].headers['x-proctor-session-token'], 'renewed');
  assert.equal(pendingAlertReports.size, 0);
});

test('a late heartbeat failure after exam finish cannot restart the reconnect loop', async () => {
  const response = deferred();
  let reconnects = 0, captureRecoveries = 0;
  const state = { session: { id: 'a', status: 'IN_EXAM' }, heartbeatBusy: false, heartbeatRetryAt: 0, monitoringGeneration: 1, finishedScreenVisible: false };
  const context = rendererFunctions(['heartbeatTick'], {
    state, recoverStoppedCaptures: () => captureRecoveries++, sendHeartbeat: () => response.promise, setOfflineStatus() {}, startReconnectLoop: () => reconnects++
  });
  const heartbeat = context.heartbeatTick();
  state.monitoringGeneration++;
  state.finishedScreenVisible = true;
  response.reject(new Error('offline'));
  await heartbeat;
  assert.equal(captureRecoveries, 1, 'local capture recovery still runs before waiting on the heartbeat');
  assert.equal(reconnects, 0);
  assert.equal(state.heartbeatBusy, false);
});

test('a cancelled WHIP connection resolving late is closed, not installed as a publisher', async () => {
  const result = deferred();
  let closes = 0;
  const attempt = { sessionId: 'a' };
  const state = { session: { id: 'a' }, whipAttempts: new Map([['DESKTOP_SCREEN', attempt]]), whipPublishers: new Map(), finishedScreenVisible: false };
  const context = rendererFunctions(['startWhipChannel'], {
    state, clearWhipReconnect() {}, publishDesktopWhip: () => result.promise
  });
  const connection = context.startWhipChannel('DESKTOP_SCREEN', {}, attempt);
  state.whipAttempts.clear();
  result.resolve({ stop: async () => closes++ });
  await connection;
  assert.equal(closes, 1);
  assert.equal(state.whipPublishers.size, 0);
});

test('offline alert replay shares one flush and caps in-flight requests at three', async () => {
  const pending = Array.from({ length: 24 }, (_, id) => ({ id: `incident-${id}`, serverUrl: 'https://exam.test',
    sessionToken: 'original', payload: { sessionId: 'a', type: 'SCREEN_SWITCH', eventId: `event-${id}`,
      occurredAt: '2026-10-15T10:00:00.000Z' } }));
  const pendingAlertReports = new Map(pending.map(item => [item.id, item]));
  const calls = [], active = [];
  let inFlight = 0, peak = 0, reads = 0, now = Date.now();
  const context = rendererFunctions(['sendPendingAlert', 'flushPendingAlerts'], {
    state: { session: { id: 'a' }, sessionToken: 'renewed', serverUrl: 'https://exam.test' },
    Date: class extends Date { static now() {return now;} }, pendingAlertReports, alertRequests: new Set(), lastAlertReports: new Map(), AbortController,
    window: { setTimeout, clearTimeout },
    withAlertStore: async (mode) => { if (mode === 'readonly') { reads++; return pending; } },
    fetchJsonFromRenderer: async (_path, request) => {
      inFlight++; peak = Math.max(peak, inFlight); calls.push(JSON.parse(request.body).eventId);
      const response = deferred(); active.push(response); await response.promise; inFlight--;
    }
  });
  const flushes = Array.from({ length: 10 }, () => context.flushPendingAlerts());
  await tick();
  assert.equal(reads, 1);
  assert.equal(calls.length, 3);
  for (let batch = 0; batch < 4; batch++) {
    if (batch) {
      now += 10_000;
      flushes.push(context.flushPendingAlerts());
      await tick();
    }
    for (let wave = 0; wave < 2; wave++) { active.splice(0).forEach(response => response.resolve()); await tick(); }
    await Promise.all(flushes);
    assert.equal(calls.length, 6 * (batch + 1));
    await context.flushPendingAlerts();
    assert.equal(calls.length, 6 * (batch + 1), 'heartbeats cannot accelerate backlog drain');
  }
  assert.equal(reads, 1, 'idle heartbeat flushes reuse the loaded durable queue');
  assert.equal(peak, 3);
  assert.equal(calls.length, 24);
  assert.equal(new Set(calls).size, 24);
  assert.equal(pendingAlertReports.size, 0);
});

test('temporarily muted capture keeps the existing publisher until a replacement is ready', async () => {
  const screenStream = { id: 'screen' };
  const publisher = { stream: screenStream };
  const state = {
    session: { id: 'session', status: 'IN_EXAM' }, screenStream,
    rtmpStreamingSessionId: 'session', whipPublishers: new Map([['DESKTOP_SCREEN', publisher]]),
    whipAttempts: new Map()
  };
  const context = rendererFunctions(['startRtmpStreams'], {
    state, screenCaptureLive: () => false,
    stopWhipChannel: () => assert.fail('muting did not replace the captured track')
  });
  await context.startRtmpStreams();
  assert.equal(state.whipPublishers.get('DESKTOP_SCREEN'), publisher);
});
