import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prisma } from '../src/lib/db';
import { triggerDeferredJudge } from '../src/lib/deferred-judge';

test('50 submission triggers share one queue scan and a later trigger can drain newly saved submissions', async () => {
  const originalContest = prisma.contestSubmission.findFirst;
  const originalTrial = prisma.problemSubmission.findFirst;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let scans = 0;
  prisma.contestSubmission.findFirst = (async () => {
    scans++;
    await held;
    return null;
  }) as unknown as typeof originalContest;
  prisma.problemSubmission.findFirst = (async () => null) as unknown as typeof originalTrial;
  try {
    const submissions = Array.from({ length: 50 }, () => triggerDeferredJudge());
    assert.equal(scans, 1, 'a submit burst must not scan the same durable queue 50 times');
    release();
    await Promise.all(submissions);
    assert.equal(scans, 1, 'sharing continues through completion of the same scan');
    await triggerDeferredJudge();
    assert.equal(scans, 2, 'new submissions can be processed after the first worker finishes');
  } finally {
    release();
    await triggerDeferredJudge();
    prisma.contestSubmission.findFirst = originalContest;
    prisma.problemSubmission.findFirst = originalTrial;
  }
});
