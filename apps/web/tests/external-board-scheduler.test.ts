import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { prisma } from '../src/lib/db';
import { requestExternalBoardPush, startExternalBoardWorker } from '../src/lib/external-board';

test('empty board installations poll less often and configuring a board wakes the scheduler immediately', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  const worker = globalThis as typeof globalThis & { externalBoardTimer?: ReturnType<typeof setInterval>; externalBoardIdleUntil?: number };
  let due: { id: string | null }[] = [];
  let scans = 0;
  const dispatched: string[] = [];
  const readDue = prisma.$queryRaw;
  const readExam = prisma.exam.findUnique;
  prisma.$queryRaw = (async () => { scans++; return due; }) as typeof readDue;
  prisma.exam.findUnique = (async ({ where }: { where: { id: string } }) => {
    dispatched.push(where.id);
    return null;
  }) as unknown as typeof readExam;
  async function tick(seconds: number) {
    for (let n = 0; n < seconds; n++) {
      t.mock.timers.tick(1000);
      await setImmediate();
    }
  }
  try {
    startExternalBoardWorker();
    await tick(60);
    assert.equal(scans, 12);
    due = [{ id: 'enabled' }];
    requestExternalBoardPush('enabled');
    await setImmediate();
    assert.equal(scans, 13);
    assert.deepEqual(dispatched, ['enabled']);

    due = [{ id: null }]; // Configured board with a lease or a future deadline.
    await tick(5);
    assert.equal(scans, 18);
    assert.deepEqual(dispatched, ['enabled']);
    due = [{ id: 'after-deadline' }];
    await tick(1);
    assert.deepEqual(dispatched, ['enabled', 'after-deadline']);

    due = [];
    await tick(1);
    const previous = scans;
    due = [{ id: 'other-process' }];
    await tick(4);
    assert.equal(scans, previous);
    await tick(1);
    assert.equal(dispatched.at(-1), 'other-process');
  } finally {
    prisma.$queryRaw = readDue;
    prisma.exam.findUnique = readExam;
    clearInterval(worker.externalBoardTimer);
    delete worker.externalBoardTimer;
    delete worker.externalBoardIdleUntil;
  }
});
