import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startVisiblePolling } from '../src/components/monitor-polling';
import { readContestAdminSnapshot } from '../src/components/contest-admin-snapshot';

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

test('list polling accelerates while judging, suspends in the background and releases its visibility listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = Object.assign(new EventTarget(), { hidden: false });
  Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
  let reads = 0;
  let pending = false;
  const poller = startVisiblePolling(async () => { reads++; }, () => pending ? 1000 : 10_000);
  try {
    await flush();
    t.mock.timers.tick(9999); await flush(); assert.equal(reads, 1);
    pending = true;
    t.mock.timers.tick(1); await flush(); assert.equal(reads, 2);
    t.mock.timers.tick(1000); await flush(); assert.equal(reads, 3);
    page.hidden = true; page.dispatchEvent(new Event('visibilitychange'));
    t.mock.timers.tick(60_000); await flush(); assert.equal(reads, 3);
    page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
    await flush(); assert.equal(reads, 4);
    poller.stop();
    page.hidden = true; page.dispatchEvent(new Event('visibilitychange'));
    page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
    t.mock.timers.tick(60_000); await flush(); assert.equal(reads, 4);
  } finally {
    poller.stop();
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('XCPC controls reuse the validated snapshot, retain authoritative server time, and propagate access changes', async t => {
  const requests: Headers[] = [];
  const replies = [
    Response.json({ ok: true, data: { revision: 4 } }, { headers: { etag: '"exam-4"' } }),
    new Response(null, { status: 304, headers: { 'x-contest-server-time': '1800000000000' } }),
    Response.json({ ok: false, message: '无权管理' }, { status: 403 }),
  ];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(new Headers(init.headers));
    return replies.shift()!;
  });
  const signal = new AbortController().signal;
  const first = await readContestAdminSnapshot<{ revision: number }>('/contest', null, signal);
  assert.ok(first.changed);
  assert.deepEqual(first.data, { revision: 4 });
  const cached = await readContestAdminSnapshot('/contest', first.etag, signal);
  assert.equal(requests[0].has('if-none-match'), false);
  assert.equal(requests[1].get('if-none-match'), '"exam-4"');
  assert.ok(!cached.changed);
  assert.equal(cached.headers.get('x-contest-server-time'), '1800000000000');
  await assert.rejects(readContestAdminSnapshot('/contest', first.etag, signal), /无权管理/);
});
