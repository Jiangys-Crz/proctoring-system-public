import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerClock } from '@cwnupaa/proctor-shared/server-clock';
import { syncOverlayClock } from '../src/contest-live-overlay/server-clock';

test('the contest clock follows the server across browser clock changes and 304 responses', t => {
  let elapsed = 2000;
  let deviceTime = Date.UTC(2035, 0, 1);
  const start = Date.UTC(2026, 11, 5, 5);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => deviceTime);
  const clock = new ServerClock();
  assert.ok(Number.isNaN(clock.now()));

  syncOverlayClock(clock, new Headers({ 'x-contest-server-time': String(start - 1000) }));
  assert.equal(clock.now(), start - 1000);
  deviceTime -= 20 * 365 * 86_400_000;
  elapsed += 1500;
  assert.equal(clock.now(), start + 500);

  const unchanged = new Response(null, { status: 304, headers: { 'x-contest-server-time': String(start + 550) } });
  syncOverlayClock(clock, unchanged.headers);
  syncOverlayClock(clock, new Headers());
  elapsed += 1000;
  assert.equal(clock.now(), start + 1550);
});
