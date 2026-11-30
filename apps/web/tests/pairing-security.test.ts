import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prisma } from '../src/lib/db';
import { consumeInitialPairingAttempt } from '../src/lib/pairing-limits';
import { POST } from '../src/app/api/client/pair/route';

test('initial pairing bounds device retries and random-ID buckets without grouping campus peers', async () => {
  const originals = { upsert: prisma.requestRateBucket.upsert, transaction: prisma.$transaction };
  const now = Date.now;
  Date.now = () => 1_800_000_000_000;
  const counts = new Map<string, number>();
  const upsert = async ({ where, create, update }: {
    where: { id: string }; create: { count: number }; update: { count: { increment: number } };
  }) => {
    const previous = counts.get(where.id);
    const count = previous === undefined ? create.count : previous + update.count.increment;
    counts.set(where.id, count);
    return { count };
  };
  prisma.requestRateBucket.upsert = upsert as never;
  prisma.$transaction = (async (run: (tx: { requestRateBucket: { upsert: typeof upsert } }) => unknown) =>
    run({ requestRateBucket: { upsert } })) as never;
  try {
    for (let attempt = 0; attempt < 10; attempt++) await consumeInitialPairingAttempt('repeated-device');
    await assert.rejects(consumeInitialPairingAttempt('repeated-device'), { status: 429 });
    await consumeInitialPairingAttempt('other-device-on-the-same-network');
    counts.clear();
    for (let index = 0; index < 5990; index += 32) {
      await Promise.all(Array.from({ length: Math.min(32, 5990 - index) }, (_, offset) =>
        consumeInitialPairingAttempt(`random-device-${index + offset}`)));
    }
    const burst = await Promise.allSettled(Array.from({ length: 110 }, (_, index) =>
      consumeInitialPairingAttempt(`boundary-${index}`)));
    for (const result of burst.slice(0, 10)) assert.equal(result.status, 'fulfilled');
    for (const result of burst.slice(10)) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.status, 429);
    }
    assert.equal(counts.size, 6001);
  } finally {
    prisma.requestRateBucket.upsert = originals.upsert;
    prisma.$transaction = originals.transaction;
    Date.now = now;
  }
});

test('public pairing rejects oversized JSON and exhausted budgets before creating any code', async () => {
  const originals = { create: prisma.pairingSession.create, transaction: prisma.$transaction };
  let created = 0;
  let counters = 0;
  prisma.pairingSession.create = (async () => { created++; throw new Error('must not create'); }) as never;
  const upsert = async () => { counters++; return { count: 6001 }; };
  prisma.$transaction = (async (run: (tx: { requestRateBucket: { upsert: typeof upsert } }) => unknown) =>
    run({ requestRateBucket: { upsert } })) as never;
  const request = (body: object) => new Request('http://localhost/api/client/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await POST(request({ deviceId: 'fixture-desktop', hostname: 'x'.repeat(17_000) }))).status, 400);
    assert.equal(counters, 0);
    assert.equal((await POST(request({ deviceId: 'fixture-desktop' }))).status, 429);
    assert.equal((await POST(request({ deviceId: 'fixture-desktop', publicTest: true, screenOk: true, desktopCameraOk: true }))).status, 429);
    assert.equal(counters, 2);
    assert.equal(created, 0);
  } finally {
    prisma.$transaction = originals.transaction;
    prisma.pairingSession.create = originals.create;
  }
});
