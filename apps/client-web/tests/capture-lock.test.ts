import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquireCaptureLock } from '../src/lib/capture-lock';

test('a repeated browser page cannot acquire the camera lock until the owner releases it', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let locked = false;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name: string, _options: unknown, callback: (lock: object | null) => Promise<void>) => {
      if (locked) return callback(null);
      locked = true;
      try { await callback({}); } finally { locked = false; }
    } } }
  });
  try {
    const release = await acquireCaptureLock('session');
    assert.equal(typeof release, 'function');
    assert.equal(await acquireCaptureLock('session'), null);
    release?.();
    await new Promise(resolve => setImmediate(resolve));
    const nextRelease = await acquireCaptureLock('session');
    assert.equal(typeof nextRelease, 'function');
    nextRelease?.();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
