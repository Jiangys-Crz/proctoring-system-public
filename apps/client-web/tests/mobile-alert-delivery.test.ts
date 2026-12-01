import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MobileAlertDelivery, type MobileAlert } from '../src/lib/mobile-alert-delivery';

test('an ongoing outage posts once while independent signals and confirmed recovery create new events', async () => {
  const queue = new MobileAlertDelivery();
  const now = Date.now();
  const first = queue.record('camera', 'lost', now)!;
  const sent: MobileAlert[] = [];
  const deliver = async (event: MobileAlert) => { sent.push(event); };
  await queue.send(first, deliver);
  assert.equal(sent.length, 1);
  for (let i = 0; i < 120; i++) assert.equal(queue.record('camera', 'still lost', now + i * 5000), undefined);
  const next = now + 600_000;
  assert(queue.record('manual', 'manual', next));
  assert.equal(queue.record('manual', 'manual', next + 1), undefined);
  assert(queue.record('switch', 'left page', next));
  assert(queue.record('connection', 'offline', next));
  queue.observe('camera', true, next);
  queue.observe('camera', true, next + 30_000);
  assert.equal(queue.record('camera', 'flicker', next + 30_001), undefined);
  for (const offset of [35_000, 40_000, 45_000]) queue.observe('camera', true, next + offset);
  const again = queue.record('camera', 'new loss', next + 47_000)!;
  assert(again && again !== first);
  await queue.send(again, deliver);
  assert.deepEqual(sent.map(event => event.message), ['lost', 'new loss']);
});

test('failed delivery backs off, keeps event ID/time and coalesces overlapping replay', async () => {
  const queue = new MobileAlertDelivery();
  const original = queue.record('switch', 'left page')!;
  const observed: MobileAlert[] = [];
  let finish = () => {};
  await queue.send(original, async event => { observed.push(event); throw Error('unreachable'); });
  const deliver = async (event: MobileAlert) => {
    observed.push(event);
    await new Promise<void>(resolve => { finish = resolve; });
  };
  await Promise.all([queue.flush(deliver), queue.send(original, deliver)]);
  assert.equal(observed.length, 1);
  const replay = queue.flush(deliver, true);
  await queue.flush(deliver, true);
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[1], observed[0]);
  finish(); await replay;
  await queue.flush(deliver);
  assert.equal(observed.length, 2);
});
