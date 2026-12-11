import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import ts from 'typescript';
import { digestPasswordForStorage } from '../src/lib/password-crypto';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireDependency = createRequire(resolve(web, 'package.json'));
function loader(mocks: Record<string, unknown>) {
  const modules = new Map<string, any>();
  function load(file: string): any {
    if (modules.has(file)) return modules.get(file);
    const module = { exports: {} as any }; modules.set(file, module.exports);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    new Function('require', 'module', 'exports', code)((name: string) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('@/')) return load(resolve(web, 'src', `${name.slice(2)}.ts`));
      if (name.startsWith('.')) return load(resolve(dirname(file), `${name}.ts`));
      if (name === '@cwnupaa/proctor-shared') return load(resolve(web, '../../packages/shared/src/index.ts'));
      return requireDependency(name);
    }, module, module.exports);
    modules.set(file, module.exports); return module.exports;
  }
  return (route: string) => load(resolve(web, 'src', route));
}

test('bulk admin import hashes one account at a time before a single atomic write', async () => {
  const password = 'synthetic-shared-password';
  let activeHashes = 0, completedHashes = 0, maxActiveHashes = 0, transactions = 0;
  let conflict: 'associated' | 'split' | null = null;
  const imported: string[] = [];
  type Write = { data: { username: string; passwordHash: string; email: string | null }; select: object };
  const route = loader({
    '@/lib/auth': { requireSuperAdmin: async () => {}, AuthError: class extends Error {} },
    bcryptjs: { async hash(digest: string, cost: number) {
      assert.equal(digest, digestPasswordForStorage(password));
      assert.equal(cost, 12);
      maxActiveHashes = Math.max(maxActiveHashes, ++activeHashes);
      const hash = await bcrypt.hash(digest, cost);
      completedHashes++;
      activeHashes--;
      return hash;
    } },
    '@/lib/db': { prisma: { async $transaction(run: (tx: object) => Promise<void>) {
      transactions++;
      assert.equal(activeHashes, 0);
      assert.equal(completedHashes, transactions * 2);
      const staged: string[] = [];
      async function write({ data, select }: Write) {
        assert.deepEqual(select, { id: true });
        assert.equal('password' in data, false);
        assert.equal(data.email, null);
        staged.push(data.passwordHash);
        return { id: data.username };
      }
      await run({ user: {
        findMany: async ({ where }: { where: { OR: { username?: string }[] } }) => {
          if (where.OR[0].username === 'new') return [];
          if (conflict === 'split') return [{ id: 'one' }, { id: 'two' }];
          return [{ id: 'existing', associationImported: conflict === 'associated' }];
        },
        create: async (query: Write) => { assert.equal(query.data.username, 'new'); return write(query); },
        update: async (query: Write & { where: { id: string } }) => { assert.equal(query.where.id, 'existing'); return write(query); },
      } });
      imported.push(...staged);
    } } },
  })('app/api/users/route.ts');
  const rows = ['new', 'existing'].map(username => ({ username, realName: username, school: 'school', numberId: username, password }));
  const response = await route.POST(request({ users: rows }));
  assert.deepEqual(await response.json(), { ok: true, data: { imported: 2 } });
  assert.equal(maxActiveHashes, 1);
  assert.notEqual(bcrypt.getSalt(imported[0]), bcrypt.getSalt(imported[1]));
  assert.equal((await route.POST(request({ users: [rows[0], rows[0]] }))).status, 400);
  assert.equal(completedHashes, 2);
  for (conflict of ['associated', 'split'] as const) {
    assert.equal((await route.POST(request({ users: rows }))).status, 400);
    assert.equal(imported.length, 2, 'a conflict on the second row rolls back the first write');
  }
});
function fixture(manager = false, allowOverviewRead = false) {
  const user = { id: 'proctor-a', role: 'ADMIN', status: 'ACTIVE' };
  const queries: any = {};
  let writes = 0;
  const candidate = { id: 'candidate-a', examId: 'exam', password: 'synthetic-password', name: 'A', teamName: 'team' };
  const db: any = {
    systemSetting: { findUnique: async () => null },
    exam: {
      findFirst: async () => ({ id: 'exam', _count: { administrators: Number(manager) } }),
      findMany: async (q: any) => { queries.exams = q; return [{ id: 'exam', createdById: 'other-admin', administrators: [], _count: { candidates: 1 } }]; },
      findUnique: async (q: any) => { queries.exam = q; return { id: 'exam', startAt: new Date('2026-01-01T00:00:00Z'), endAt: new Date(Date.now() + 60_000), problems: [], candidates: [], rooms: [
        { id: 'room-a', proctors: [{ user: { id: user.id, passwordHash: 'synthetic-admin-hash' } }], candidates: [{ candidate }] },
      ], _count: { candidates: 1, submissions: 1 } }; },
    },
    examAdministrator: { findUnique: async () => manager ? { examId: 'exam' } : null },
    $queryRaw: async (sql: TemplateStringsArray, ...parameters: string[]) => {
      if (sql[0].includes('SELECT c.id FROM Candidate c')) {
        const [candidateId, administratorId, proctorId] = parameters;
        assert.deepEqual([administratorId, proctorId], [user.id, user.id]);
        assert.match(sql.join('?'), /r\.examId = c\.examId/);
        return manager || candidateId === candidate.id ? [{ id: candidateId }] : [];
      }
      return [{ candidateId: candidate.id }];
    },
    candidate: { findUnique: async (q: any) => q.include ? { ...candidate, exam: { startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 60_000) } } : ({ examId: 'exam' }),
      findMany: async (q: any) => q.where?.teamName ? [candidate, { ...candidate, id: 'candidate-b' }] : [candidate] },
    clientSession: {
      findUnique: async ({ where }: any) => ({ id: where.id, examId: 'exam', candidateId: where.id === 'session-b' ? 'candidate-b' : 'candidate-a' }),
      findFirst: async ({ where }: any) => where.id === 'session-b' ? null : { id: where.id, candidateId: 'candidate-a', examId: 'exam' },
    },
    alert: { findUnique: async () => ({ id: 'global-alert', examId: 'exam', candidateId: null }) },
    $transaction: async (read: (tx: unknown) => Promise<unknown>, options?: { isolationLevel?: string }) => {
      if (allowOverviewRead && options?.isolationLevel === 'RepeatableRead') {
        return read({ exam: db.exam, contestSubmission: db.contestSubmission });
      }
      writes++;
      assert.fail('unauthorized request must never open a write transaction');
    },
    examRoomProctor: { count: async () => 1 },
    examRoomCandidate: { count: async ({ where }: any) => where.candidateId === 'candidate-a' ? 1 : 0 },
    printJob: {
      findMany: async (q: any) => { queries.print = q; return []; },
      findFirst: async ({ where }: any) => ({ id: where.id, examId: 'exam', candidateId: where.id === 'job-b' ? 'candidate-b' : 'candidate-a', content: 'code', title: 'print', createdAt: new Date() }),
      updateMany: async (q: any) => { queries.printUpdate = q; writes++; return { count: 1 }; },
    },
    contestSubmission: { findMany: async (q: any) => { queries.submissions = q; return []; } },
    examQuestion: { findMany: async () => [] },
    examAnnouncement: { findMany: async (q: any) => { queries.announcements = q; return []; }, create: async () => { writes++; return { id: 'announcement' }; } },
  };
  class AuthError extends Error { status = 401; }
  const load = loader({ '@/lib/db': { prisma: db }, './db': { prisma: db }, '@/lib/auth': { requireUser: async () => user, AuthError },
    '@/lib/session-health': { finalizeEndedExam: async () => {}, markStaleSessionsOffline: async () => {} },
    '@/lib/leaderboards': { calculateLeaderboards: () => ({}) },
    '@/lib/storage': { publicObjectUrl: async (path: string) => path, storeBuffer: async () => { writes++; assert.fail('unauthorized audio must never be stored'); } },
  });
  return { load, queries, writes: () => writes };
}
const context = { params: Promise.resolve({ id: 'exam' }) };
const request = (body?: object) => new Request('http://localhost:4031/api/test', body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});

test('exam details scope proctor rooms and redact nested credentials', async () => {
  const f = fixture(); const route = f.load('app/api/exams/[id]/route.ts');
  const response = await route.GET(request(), context); assert.equal(response.status, 200);
  assert.deepEqual(f.queries.exam.include.rooms.where, { proctors: { some: { userId: 'proctor-a' } } });
  const body = await response.json();
  assert.equal(body.data.rooms[0].proctors[0].user.passwordHash, undefined);
  assert.equal(body.data.rooms[0].candidates[0].candidate.password, undefined);
});

test('exam managers can save only the Reaction logo mode without editing the contest definition', async () => {
  const user = { id: 'exam-admin', role: 'ADMIN' };
  const exams = new Map([['exam', 'SCHOOL'], ['other-exam', 'SCHOOL']]);
  let manageable = true;
  let assignmentRevoked = false;
  let publicTest = false;
  let writes = 0;
  class AuthError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  }
  const tx = { $queryRaw: async () => [], exam: {
    update: async ({ where, data }: { where: { id: string }; data: { reactionLogoMatchBy: string } }) => {
      assert.deepEqual(Object.keys(data), ['reactionLogoMatchBy']);
      if (!exams.has(where.id)) throw new Prisma.PrismaClientKnownRequestError('Exam not found', { code: 'P2025', clientVersion: 'test' });
      writes++;
      exams.set(where.id, data.reactionLogoMatchBy);
      return data;
    },
  } };
  const load = loader({
    '@/lib/auth': { AuthError, requireUser: async () => user },
    '@/lib/permissions': { canManageExam: async (_user: unknown, _examId: string, locked?: typeof tx) =>
      manageable && !(locked && assignmentRevoked) },
    '@/lib/public-test': { isPublicTestExam: async () => publicTest },
    '@/lib/exam-save': { saveExam: () => assert.fail('logo-only save must not call the contest editor') },
    '@/lib/db': { prisma: { $transaction: async (operation: (transaction: typeof tx) => unknown) => operation(tx) } },
  });
  const route = load('app/api/exams/[id]/route.ts');
  const change = (value: string, id = 'exam') => route.PATCH(new Request('http://localhost:4031/api/exams/' + id, {
    method: 'PATCH', body: JSON.stringify({ reactionLogoMatchBy: value }),
  }), { params: Promise.resolve({ id }) });

  const college = await change('COLLEGE');
  assert.equal(college.status, 200);
  assert.deepEqual((await college.json()).data, { reactionLogoMatchBy: 'COLLEGE' });
  assert.equal(exams.get('exam'), 'COLLEGE');
  assert.equal(exams.get('other-exam'), 'SCHOOL');
  assert.equal((await change('DEPARTMENT')).status, 400);
  assert.equal((await change('SCHOOL', 'missing')).status, 404);
  manageable = false;
  assert.equal((await change('SCHOOL')).status, 403);
  manageable = true;
  assignmentRevoked = true;
  assert.equal((await change('SCHOOL')).status, 403);
  assignmentRevoked = false;
  publicTest = true;
  assert.equal((await change('SCHOOL')).status, 403);
  assert.equal(writes, 1);
  publicTest = false;
  assert.equal((await change('SCHOOL')).status, 200);
  assert.equal(exams.get('exam'), 'SCHOOL');
});

test('Reaction logo preview uses the saved mode and an exact team account match', async () => {
  const candidate = { examNumber: 'Team01', school: '测试大学', college: '计算机学院', exam: { reactionLogoMatchBy: 'SCHOOL' } };
  const load = loader({
    '../_shared': {
      requireReactionAdmin: async (examId: string) => assert.equal(examId, 'exam'),
      reactionRouteError: (error: { status?: number }) => new Response(null, { status: error.status || 500 }),
    },
    '@/lib/db': { prisma: { candidate: {
      findFirst: async ({ where }: { where: { examId: string; examNumber: string } }) => {
        assert.equal(where.examId, 'exam');
        return where.examNumber.toLowerCase() === 'team01' ? candidate : null;
      },
    } } },
    '@/lib/reaction-branding': {
      resolveReactionBrandingLogo: async (name: string | null) => ({ path: name || undefined }),
      readBuiltinReactionBadge: async () => Buffer.from('default'),
    },
    '@/lib/reaction-presentation': { readReactionAsset: async (_namespace: string, name: string) => Buffer.from(name) },
  });
  const route = load('app/api/exams/[id]/reactions/appearance-preview/route.ts');
  const preview = (teamId: string) => route.GET(new Request(`http://localhost:4031/api/exams/exam/reactions/appearance-preview?kind=logo&teamId=${teamId}`), context);
  assert.equal(await (await preview('Team01')).text(), '测试大学');
  candidate.exam.reactionLogoMatchBy = 'COLLEGE';
  assert.equal(await (await preview('Team01')).text(), '计算机学院');
  assert.equal((await preview('team01')).status, 404);
  assert.equal(await (await preview('')).text(), 'default');
});

test('candidate credentials are obtainable only through managed candidate endpoint', async () => {
  const denied = fixture(); assert.equal((await denied.load('app/api/exams/[id]/candidates/route.ts').GET(request(), context)).status, 403);
  const allowed = fixture(true); const response = await allowed.load('app/api/exams/[id]/candidates/route.ts').GET(request(), context);
  assert.equal(response.status, 200); assert.equal((await response.json()).data[0].password, 'synthetic-password');
});

test('print list and mutation enforce room ownership; unauthorized task never writes or renders', async () => {
  const f = fixture(); const route = f.load('app/api/exams/[id]/print-jobs/route.ts');
  assert.equal((await route.GET(request(), context)).status, 200);
  assert.deepEqual(f.queries.print.where.candidate.rooms.some.room.proctors.some, { userId: 'proctor-a' });
  assert.equal((await route.PATCH(request({ id: 'job-b', action: 'REJECTED', reason: 'test' }), context)).status, 403);
  assert.equal(f.writes(), 0);
  const document = f.load('app/api/exams/[id]/print-jobs/[jobId]/document/route.ts');
  assert.equal((await document.GET(request(), { params: Promise.resolve({ id: 'exam', jobId: 'job-b' }) })).status, 403);
  assert.equal((await route.PATCH(request({ id: 'job-a', action: 'PRINTED' }), context)).status, 200);
  assert.deepEqual(f.queries.printUpdate.where.candidate.rooms.some.room.proctors.some, { userId: 'proctor-a' });
});

test('only assigned managers can view the exam leaderboard and its data', async () => {
  const proctor = fixture();
  assert.equal((await proctor.load('app/api/exams/[id]/overview/route.ts').GET(request(), context)).status, 403);
  const f = fixture(true, true); const response = await f.load('app/api/exams/[id]/overview/route.ts').GET(request(), context);
  assert.equal(response.status, 200);
  const scope = { examId: 'exam' };
  assert.deepEqual(f.queries.exam.select.candidates.where, scope);
  assert.deepEqual(f.queries.exam.select._count.select.candidates.where, scope);
  assert.deepEqual(f.queries.exam.select._count.select.submissions.where.candidate, scope);
  assert.deepEqual(f.queries.submissions.where.candidate, scope);
  await response.arrayBuffer();
});

test('historical overview queries only submissions inside the scoring window and reports current server time', async t => {
  const snapshot = new Date('2026-01-01T00:01:00Z');
  const current = '2026-02-01T10:15:30.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(current) });
  const history = (time: number) => new Request('http://localhost/api/exams/exam/overview?timePoint=' + time);
  const f = fixture(true, true);
  const route = f.load('app/api/exams/[id]/overview/route.ts');
  const response = await route.GET(history(+snapshot), context);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.serverNow, current);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const window = f.queries.submissions.where.createdAt;
  assert.deepEqual(window.gte, new Date('2026-01-01T00:00:00Z'));
  assert.ok(window.lt > snapshot);
  assert.deepEqual(window.lte, snapshot);
  const early = fixture(true, true);
  const empty = await early.load('app/api/exams/[id]/overview/route.ts').GET(history(+window.gte - 1), context);
  assert.equal(empty.status, 200);
  await empty.arrayBuffer();
  assert.equal(early.queries.submissions, undefined);
});

test('the overview summary includes current server time and skips candidates, submissions and leaderboard calculation', async t => {
  const current = '2026-02-01T10:15:30.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(current) });
  const url = new Request('http://localhost/api/exams/exam/overview?view=summary');
  const proctor = fixture();
  assert.equal((await proctor.load('app/api/exams/[id]/overview/route.ts').GET(url, context)).status, 403);
  const f = fixture(true);
  const response = await f.load('app/api/exams/[id]/overview/route.ts').GET(url, context);
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.serverNow, current);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(data.leaderboard, undefined);
  assert.equal(data.exam.participantCount, 1);
  assert.equal(f.queries.submissions, undefined);
  assert.equal(f.queries.exam.select.candidates, undefined);
  assert.deepEqual(f.queries.exam.select._count.select.candidates.where, { examId: 'exam' });
});

test('paged submission reads are bounded and fetch code only for an authorized single record', async () => {
  let allowed = true;
  const date = new Date('2026-01-01T01:01:01Z');
  const rows = Array.from({ length: 75 }, (_, index) => ({
    id: String(100 - index), score: 50, problem: { score: 100, hydroScore: 100 }, createdAt: date,
  }));
  let loads = 0;
  const load = loader({
    '@/lib/auth': { requireUser: async () => ({ id: 'viewer' }), AuthError: Error },
    '@/lib/permissions': { canManageExam: async () => allowed },
    '@/lib/db': { prisma: {
      exam: { findUnique: async () => ({ id: 'exam', contestRule: 'XCPC' }) },
      contestSubmission: {
        findMany: async (q: any) => {
          loads++;
          assert.equal(q.take, 51);
          assert.equal(q.where.examId, 'exam');
          assert.equal(q.select.code, undefined);
          assert.equal(q.select.testCases, undefined);
          if (!q.where.OR) return rows.slice(0, 51);
          assert.deepEqual(q.where.OR, [{ createdAt: { lt: date } }, { createdAt: date, id: { lt: rows[49].id } }]);
          return rows.slice(50);
        },
        findFirst: async (q: any) => {
          loads++;
          assert.deepEqual(q.select, { code: true });
          assert.equal(q.where.id, 'selected');
          return q.where.examId === 'exam' ? { code: 'submitted content' } : null;
        },
      },
    } },
    '@/lib/contest-rejudge': {},
  });
  const route = load('app/api/exams/[id]/submissions/route.ts');
  const detail = load('app/api/exams/[id]/submissions/[submissionId]/route.ts');
  const page = (query = '') => route.GET(new Request('http://localhost/api/test?view=page' + query), context);
  const code = (id: string) => detail.GET(request(), { params: Promise.resolve({ id, submissionId: 'selected' }) });
  const first = (await (await page()).json()).data;
  assert.equal(first.rows.length, 50);
  const second = (await (await page('&' + new URLSearchParams(first.next))).json()).data;
  assert.equal(second.next, null);
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.id)).size, 75);
  assert.equal((await page('&before=invalid')).status, 400);
  assert.deepEqual((await (await code('exam')).json()).data, { code: 'submitted content' });
  assert.equal((await code('other')).status, 404);
  allowed = false;
  assert.equal((await code('exam')).status, 403);
  assert.equal((await page()).status, 403);
  assert.equal(loads, 4);
});

test('submission verdict filters reach the database with search, problem and cursor constraints', async () => {
  const reads: any[] = [];
  const route = loader({
    '@/lib/auth': { requireUser: async () => ({ id: 'admin' }), AuthError: class extends Error {} },
    '@/lib/permissions': { canManageExam: async () => true },
    '@/lib/contest-rejudge': {},
    '@/lib/db': { prisma: {
      exam: { findUnique: async () => ({ id: 'exam' }) },
      contestSubmission: { findMany: async ({ where }: any) => { reads.push(where); return []; } },
    } },
  })('app/api/exams/[id]/submissions/route.ts');
  const page = (status: string) => {
    const filters = new URLSearchParams({ view: 'page', q: '1234', problemId: 'p1', status, before: '2026-01-02', beforeId: 'last' });
    return route.GET(new Request('http://localhost/api/test?' + filters), context);
  };
  for (const status of ['pending', '1', '30', '']) assert.equal((await page(status)).status, 200);
  assert.deepEqual(reads.map(where => where.status), [{ in: [0, 20, 21, 22] }, { in: [1] }, { in: [30] }, undefined]);
  for (const where of reads) {
    assert.equal(where.examId, 'exam');
    assert.equal(where.problemId, 'p1');
    assert.ok(where.candidate.OR.some((field: any) => field.studentId?.contains === '1234'));
    assert.deepEqual(where.OR[1], { createdAt: new Date('2026-01-02'), id: { lt: 'last' } });
  }
  assert.equal((await page('1,2')).status, 400);
  assert.equal(reads.length, 4);
});

test('room proctors cannot broadcast globally or see other-room targeted announcements', async () => {
  const f = fixture(); const route = f.load('app/api/exams/[id]/qa/route.ts');
  assert.equal((await route.GET(request(), context)).status, 200);
  assert.ok(f.queries.announcements.where.OR.some((scope: any) => scope.candidateId === null));
  assert.deepEqual(f.queries.announcements.where.OR[1].candidate.rooms.some.room.proctors.some, { userId: 'proctor-a' });
  assert.equal((await route.POST(request({ action: 'announce', content: 'broadcast' }), context)).status, 403);
  assert.equal((await route.POST(request({ action: 'publish', questionId: 'question-a', published: true }), context)).status, 403);
  assert.equal(f.writes(), 0);
  const managed = fixture(true); assert.equal((await managed.load('app/api/exams/[id]/qa/route.ts').POST(request({ action: 'announce', content: 'broadcast' }), context)).status, 201);
});

test('exam list aggregate counts obey candidate room scope for ordinary proctors', async () => {
  const f = fixture(); const response = await f.load('app/api/exams/route.ts').GET(request());
  assert.equal(response.status, 200);
  const candidateScope = f.queries.exams.include._count.select.candidates.where;
  assert.deepEqual(candidateScope.OR, [{ exam: { administrators: { some: { userId: 'proctor-a' } } } }, { id: { in: ['candidate-a'] } }]);
  assert.deepEqual(f.queries.exams.include._count.select.loginRequests.where.candidate, candidateScope);
  assert.deepEqual(f.queries.exams.include._count.select.alerts.where.candidate, candidateScope);
});

test('team-wide marking and exam-wide alert acknowledgement cannot cross proctor room scope', async () => {
  const f = fixture();
  const cheating = f.load('app/api/candidates/[id]/cheating/route.ts');
  assert.equal((await cheating.POST(request({ reason: 'test reason', teamWide: true }), { params: Promise.resolve({ id: 'candidate-a' }) })).status, 403);
  const ack = f.load('app/api/alerts/[id]/ack/route.ts');
  assert.equal((await ack.POST(request(), { params: Promise.resolve({ id: 'global-alert' }) })).status, 403);
  assert.equal(f.writes(), 0);
});

test('warning and voice reject a session belonging to another candidate before any write', async () => {
  const f = fixture();
  const warning = f.load('app/api/alerts/warning/route.ts');
  assert.equal((await warning.POST(request({ candidateId: 'candidate-a', sessionId: 'session-b' }))).status, 403);
  const voice = f.load('app/api/voice/route.ts');
  const form = new FormData(); form.set('candidateId', 'candidate-a'); form.set('sessionId', 'session-b');
  form.set('file', new File(['synthetic audio'], 'audio.webm', { type: 'audio/webm' }));
  assert.equal((await voice.POST(new Request('http://localhost:4031/api/voice', { method: 'POST', body: form }))).status, 403);
  assert.equal(f.writes(), 0);
});

test('AI grade suggestions require an ended KS exam and its latest non-objective submission, and never write grades', async () => {
  let allowed = false;
  const exam = { contestRule: 'KS', startAt: new Date(0), endAt: new Date(1) };
  let latest = 'sub', dispatched = 0, reads = 0;
  let settings: {model: string} | null = null;
  const problem = { examId: 'exam', problemType: 'default', title: '题目', score: 18 };
  let rateLimited = false;
  let onSuggest: (() => Promise<void>) | undefined;
  class TestRateError extends Error { status = 429; }
  const tx = {
    exam: { findUnique: async () => exam },
    contestSubmission: { findFirst: async (query: any) => {
      reads++;
      assert.deepEqual(query.where.createdAt, { gte: exam.startAt, lt: exam.endAt });
      assert.deepEqual(query.where.status, { not: 30 });
      assert.equal(query.select.candidate, undefined);
      return query.where.examId === 'exam' && query.where.id === 'sub'
        ? { id: 'sub', problemId: 'p', candidateId: 'private-id', lang: 'cpp', problem, answerFile: null } : null;
    } },
    $queryRaw: async () => [{ id: latest, answer: 'cout << 1;', statement: '输出1' }],
  };
  const auth = { requireUser: async () => ({ id: 'grader' }), AuthError: class extends Error { constructor(message: string, public status: number) { super(message); } } };
  const route = loader({
    '@/lib/auth': auth,
    './auth': auth,
    '@/lib/permissions': { canManageExam: async () => allowed },
    '@/lib/db': { prisma: { $transaction: (work: (tx: unknown) => unknown) => work(tx) } },
    '@/lib/ai-grading-settings': { getAiGradingSettings: async () => settings },
    '@/lib/ai-grading-suggestion': { MAX_GRADING_INPUT_BYTES: 98304, AiGradingError: class extends Error {},
      suggestGrade: async (_settings: unknown, input: unknown) => {
        dispatched++;
        assert.deepEqual(input, { title: '题目', statement: '输出1', maximum: 18, language: 'cpp', answer: 'cout << 1;' });
        await onSuggest?.();
        return { score: 0, reason: '评阅建议' };
      } },
    '@/lib/upload-security': { consumeRateLimit: async () => { if (rateLimited) throw new TestRateError(); }, UploadSecurityError: TestRateError },
  })('app/api/exams/[id]/grading/ai/route.ts');
  const suggest = (submissionId = 'sub', extras = {}) => route.POST(request({ submissionId, ...extras }), context);
  assert.equal((await suggest()).status, 403);
  allowed = true;
  exam.endAt = new Date(Date.now() + 100_000);
  assert.equal((await suggest()).status, 403);
  exam.endAt = new Date(1);
  exam.contestRule = 'OI';
  assert.equal((await suggest()).status, 400);
  assert.equal(reads, 0);
  exam.contestRule = 'KS';
  assert.equal((await suggest('other')).status, 404);
  assert.equal((await suggest('sub', { score: 17 })).status, 400);
  problem.problemType = 'objective';
  assert.equal((await suggest()).status, 400);
  problem.problemType = 'default';
  latest = 'newer';
  assert.equal((await suggest()).status, 409);
  latest = 'sub';
  assert.equal((await suggest()).status, 409);
  settings = { model: 'fixture' };
  rateLimited = true;
  assert.equal((await suggest()).status, 429);
  assert.equal(dispatched, 0);
  rateLimited = false;
  assert.deepEqual((await (await suggest()).json()).data, { score: 0, reason: '评阅建议' });
  assert.equal(dispatched, 1);

  let unblock!: () => void, ready!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  const saturated = new Promise<void>(resolve => { ready = resolve; });
  onSuggest = async () => { if (dispatched === 5) ready(); await held; };
  const inFlight = Array.from({ length: 4 }, () => suggest());
  await saturated;
  try { assert.equal((await suggest()).status, 429); }
  finally { unblock(); }
  assert.deepEqual((await Promise.all(inFlight)).map(response => response.status), [200, 200, 200, 200]);
  assert.equal((await suggest()).status, 200);
});
