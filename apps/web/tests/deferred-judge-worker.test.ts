import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NATIVE_SUBMISSION_LANGUAGES } from '@cwnupaa/proctor-shared';
import { prisma } from '../src/lib/db';
import { runNativeJudge } from '../src/lib/native-judge';
import { nativeJudgeCapacity, probeNativeJudgeNode } from '../src/lib/native-judge-node';
import { judgeDeferredSubmissions, triggerDeferredJudge } from '../src/lib/deferred-judge';

const currentWorker = { ready: true, testlibComparatorsOnly: true, answerFileUpload: true,
  submissionLanguages: NATIVE_SUBMISSION_LANGUAGES.map(language => language.id) };

test('node capacity honors the configured slots and the worker limit; legacy workers use one slot', () => {
  const node = { id: 'node', name: 'Worker', baseUrl: 'https://judge.invalid', enabled: true, concurrency: 6 };
  assert.equal(nativeJudgeCapacity(node, { state: 'ready' }), 1);
  assert.equal(nativeJudgeCapacity(node, { state: 'ready', maxConcurrency: 4 }), 4);
  assert.equal(nativeJudgeCapacity(node, { state: 'ready', maxConcurrency: 8 }), 6);
});

test('50 submission triggers share one queue scan and a later trigger can drain newly saved submissions', async () => {
  const originalContest = prisma.contestSubmission.findMany;
  const originalTrial = prisma.problemSubmission.findMany;
  const originalSettings = prisma.systemSetting.findUnique;
  const originalFetch = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let scanStarted!: () => void;
  const started = new Promise<void>(resolve => { scanStarted = resolve; });
  let scans = 0;
  prisma.systemSetting.findUnique = (async () => null) as unknown as typeof originalSettings;
  globalThis.fetch = async () => Response.json(currentWorker);
  prisma.contestSubmission.findMany = (async () => {
    scans++;
    scanStarted();
    await held;
    return [];
  }) as unknown as typeof originalContest;
  prisma.problemSubmission.findMany = (async () => []) as unknown as typeof originalTrial;
  try {
    const submissions = Array.from({ length: 50 }, () => triggerDeferredJudge());
    await started;
    assert.equal(scans, 1, 'a submit burst must not scan the same durable queue 50 times');
    release();
    await Promise.all(submissions);
    assert.equal(scans, 1, 'sharing continues through completion of the same scan');
    await triggerDeferredJudge();
    assert.equal(scans, 2, 'new submissions can be processed after the first worker finishes');
  } finally {
    release();
    await triggerDeferredJudge();
    prisma.contestSubmission.findMany = originalContest;
    prisma.problemSubmission.findMany = originalTrial;
    prisma.systemSetting.findUnique = originalSettings;
    globalThis.fetch = originalFetch;
  }
});

test('claim collisions use the ordered reserve from the same queue scan', async () => {
  const originalContest = prisma.contestSubmission.findMany;
  const originalClaim = prisma.contestSubmission.updateMany;
  const originalSettings = prisma.systemSetting.findUnique;
  const originalFetch = globalThis.fetch;
  let scans = 0;
  const attempted: unknown[] = [];
  prisma.systemSetting.findUnique = (async () => null) as unknown as typeof originalSettings;
  globalThis.fetch = async () => Response.json(currentWorker);
  prisma.contestSubmission.findMany = (async ({ take }: { take: number }) => {
    scans++;
    assert.ok(take >= 2);
    return [{ id: 'first', createdAt: new Date(0) }, { id: 'reserve', createdAt: new Date(1) }];
  }) as unknown as typeof originalContest;
  prisma.contestSubmission.updateMany = (async ({ where }: { where: { id: string } }) => {
    attempted.push(where.id);
    return { count: 0 };
  }) as unknown as typeof originalClaim;
  try {
    await judgeDeferredSubmissions('exam');
    assert.equal(scans, 1);
    assert.deepEqual(attempted, ['first', 'reserve']);
  } finally {
    prisma.contestSubmission.findMany = originalContest;
    prisma.contestSubmission.updateMany = originalClaim;
    prisma.systemSetting.findUnique = originalSettings;
    globalThis.fetch = originalFetch;
  }
});

test('cold judge requests preserve the complete JSON and length while sharing an in-progress revision read', async () => {
  const findRevision = prisma.nativeProblemRevision.findUnique;
  const fetchBefore = globalThis.fetch;
  const path = '测试/"sample".in';
  const contents = Buffer.alloc(192 * 1024 + 2, 0xed);
  type RevisionFixture = { config: { type: string }; files: Array<{ name: string; content: Uint8Array }> };
  let finishRead!: (revision: RevisionFixture) => void;
  const query = new Promise<RevisionFixture>(resolve => { finishRead = resolve; });
  let queries = 0;
  const ids: string[] = [];
  prisma.nativeProblemRevision.findUnique = (() => { queries++; return query; }) as unknown as typeof findRevision;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === '/health') return Response.json(currentWorker);
    const bytes = Buffer.from(await request.arrayBuffer());
    assert.equal(Number(request.headers.get('content-length')), bytes.length);
    const payload = JSON.parse(bytes.toString());
    assert.equal(request.headers.get('x-proctor-judge-concurrency'), payload.id === 'a' ? '3' : '1');
    assert.deepEqual(payload.config, { type: 'default' });
    assert.deepEqual(payload.files, [{ name: path, content: contents.toString('base64') }, { name: 'empty', content: '' }]);
    assert.equal(payload.answerFileBase64, payload.id === 'b' ? 'AP8=' : undefined);
    ids.push(payload.id);
    return Response.json({ status: 1, statusText: 'Accepted', score: 100, time: 0, memory: 0, testCases: [], subtasks: {} });
  };
  try {
    const firstNode = { id: 'a', name: 'a', baseUrl: 'https://judge-a.invalid', enabled: true, concurrency: 3 };
    const secondNode = { id: 'b', name: 'b', baseUrl: 'https://judge-b.invalid', enabled: true, concurrency: 1 };
    await Promise.all([probeNativeJudgeNode(firstNode), probeNativeJudgeNode(secondNode)]);
    const first = runNativeJudge(firstNode, 'a', 'cold', 'c', '代码');
    const second = runNativeJudge(secondNode, 'b', 'cold', '_', '', new Uint8Array([0, 255]));
    finishRead({ config: { type: 'default' }, files: [{ name: path, content: contents }, { name: 'empty', content: new Uint8Array() }] });
    await Promise.all([first, second]);
    assert.equal(queries, 1);
    assert.deepEqual(ids.sort(), ['a', 'b']);
  } finally {
    prisma.nativeProblemRevision.findUnique = findRevision;
    globalThis.fetch = fetchBefore;
  }
});

test('legacy workers do not receive runs governed by the testlib-only policy', async () => {
  const legacy = { id: 'legacy', name: 'legacy', baseUrl: 'https://judge-legacy.invalid', enabled: true, concurrency: 1 };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async input => {
    requests.push(new URL(String(input)).pathname);
    return Response.json({ ready: true });
  };
  try {
    const health = await probeNativeJudgeNode(legacy);
    assert.equal(health.state, 'unavailable');
    assert.match(health.message || '', /testlib/);
    await assert.rejects(runNativeJudge(legacy, 'trial', 'revision', 'c', 'code'), /testlib/);
    assert.deepEqual(requests, ['/health']);
  } finally { globalThis.fetch = originalFetch; }
});

test('nodes advertising old runtimes cannot receive native submissions', async () => {
  const node = { id: 'old-languages', name: 'old runtimes', baseUrl: 'https://judge-old-languages.invalid', enabled: true, concurrency: 1 };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async input => {
    requests.push(new URL(String(input)).pathname);
    return Response.json({ ...currentWorker, submissionLanguages: ['cc.cc23', 'c.c17', 'py.pypy3', 'java'] });
  };
  try {
    const health = await probeNativeJudgeNode(node);
    assert.equal(health.state, 'unavailable');
    assert.match(health.message || '', /C23/);
    await assert.rejects(runNativeJudge(node, 'trial', 'revision', 'c.c23', 'code'), /C23/);
    assert.deepEqual(requests, ['/health']);
  } finally { globalThis.fetch = originalFetch; }
});
