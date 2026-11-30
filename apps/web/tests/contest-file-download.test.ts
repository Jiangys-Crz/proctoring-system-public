import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { prisma } from '../src/lib/db';
import { hashClientSessionToken } from '../src/lib/client-auth';
import { nativeProblemFile } from '../src/lib/native-problems';
import { POST } from '../src/app/api/client/contest/file/route';

test('authenticated statement attachments are read locally even for legacy Hydro file links', async t => {
  const now = new Date();
  const problem = { id: 'row', hydroProblemId: '42', nativeRevisionId: 'revision' };
  const session = { id: 's', status: 'IN_EXAM', revokedAt: null, approvedAt: now, startedAt: now, desktopTokenHash: hashClientSessionToken('test-token'),
    candidate: { startedAt: now }, exam: { id: 'exam', platform: 'HYDRO', startAt: new Date(+now - 1000), platformContestId: 'local', published: true, problems: [problem] } };
  const replace = (target: object, key: string, implementation: unknown) => {
    const value = target as Record<string, unknown>, old = value[key]; value[key] = implementation; t.after(() => { value[key] = old; });
  };
  replace(prisma.clientSession, 'findUnique', async () => session);
  replace(prisma.examProblem, 'findFirst', async ({ where }: { where: { hydroProblemId: string } }) => where.hydroProblemId === '42' ? problem : null);
  replace(prisma, '$queryRaw', async (query: TemplateStringsArray, start: number, length: number, revisionId: string, key: string) => {
    assert.equal(revisionId, 'revision');
    assert.equal(start, 1);
    assert.equal(length, 1024 * 1024);
    assert.match(query.join('?'), /scope = 'public'/);
    const content = Buffer.from('file-bytes');
    return key === createHash('sha256').update('样例.zip').digest('hex') ? [{ content, size: content.length }] : [];
  });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected upstream request'); });
  const request = (input: object, token = 'test-token') => new Request('https://client.example.test/api/client/contest/file', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-proctor-session-token': token },
    body: JSON.stringify({ sessionId: 's', type: 'public', name: '样例.zip', problemId: '42', ...input }),
  });
  assert.equal((await POST(request({}, 'wrong-token'))).status, 401);
  session.startedAt = null as any; session.candidate.startedAt = null as any;
  assert.equal((await POST(request({}))).status, 403);
  session.startedAt = now; session.candidate.startedAt = now;
  assert.equal((await POST(request({ problemId: 'foreign' }))).status, 404);
  assert.equal((await POST(request({ name: 'unlisted.zip' }))).status, 404);
  const response = await POST(request({}));
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.equal(await response.text(), 'file-bytes');
  const legacy = await POST(request({ url: 'https://judge.example.test/d/Problems/p/42/file/%E6%A0%B7%E4%BE%8B.zip' }));
  assert.equal(legacy.status, 200); assert.equal(await legacy.text(), 'file-bytes');
  assert.equal((await POST(request({ url: 'https://judge.example.test/file/remote.zip' }))).status, 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('unconsumed and canceled attachment responses do not read the next database chunk', async t => {
  const source = Buffer.alloc(2 * 1024 * 1024 + 17);
  for (let offset = 0; offset < source.length; offset++) source[offset] = offset % 127;
  const queries: number[] = [];
  const queryRaw = prisma.$queryRaw;
  prisma.$queryRaw = (async (_query: TemplateStringsArray, start: number, length: number) => {
    queries.push(start);
    return [{ content: source.subarray(start - 1, start - 1 + length), size: source.length }];
  }) as typeof queryRaw;
  t.after(() => { prisma.$queryRaw = queryRaw; });
  const unopened = await nativeProblemFile('large-a', 'statement.zip');
  await unopened.body?.cancel();
  assert.deepEqual(queries, [1]);

  const aborted = new AbortController();
  const interrupted = await nativeProblemFile('large-b', 'statement.zip', aborted.signal);
  const reader = interrupted.body!.getReader();
  assert.equal((await reader.read()).value?.length, 64 * 1024);
  aborted.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  assert.deepEqual(queries, [1, 1]);

  const complete = await nativeProblemFile('large-c', 'statement.zip');
  assert.equal(complete.headers.get('content-length'), String(source.length));
  assert.deepEqual(Buffer.from(await complete.arrayBuffer()), source);
  assert.deepEqual(queries, [1, 1, 1, 1_048_577, 2_097_153]);
});
