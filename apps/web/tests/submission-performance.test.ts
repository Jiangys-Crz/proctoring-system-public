import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { prisma } from '../src/lib/db';
import { createClientSessionToken } from '../src/lib/client-auth';
import { POST as submissions } from '../src/app/api/client/contest/submissions/route';
import { POST as leaderboard } from '../src/app/api/client/contest/leaderboard/route';

const token = createClientSessionToken();
const defaultExam = { id: 'exam', platform: 'HYDRO', published: true, platformContestId: 'local', contestRule: 'IOI',
  startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 3600_000),
  flexible: false, showObjectiveScore: true, showTestCaseCount: true,
  problems: [{ id: 'problem', order: 0, title: 'A', problemType: 'default', scorePercent: 100, score: 100, hydroScore: 100 }] };
const row = { id: 'submission', candidateId: 'owner', actorKey: 'actor', problemId: 'problem',
  status: 22, statusText: 'Waiting', score: 0, totalTestCases: 0, passedTestCases: 0,
  time: 0, memory: 0, code: 'secret code', lang: 'cpp', testCases: [], subtasks: {},
  createdAt: new Date(), hydroRecordId: 'remote', judgeAt: null, deferredJudge: true, judgeWriteToken: 'observed-write',
  judgeClaimedAt: null, judgeError: null };
function replace(t: TestContext, target: object, key: string, implementation: unknown) {
  const record = target as Record<string, unknown>;
  const original = record[key];
  record[key] = implementation;
  t.after(() => { record[key] = original; });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext) {
  // Each scenario owns its cache key, including when multiple tests complete
  // inside one leaderboard snapshot window.
  const exam = { ...defaultExam, id: t.name };
  const session = { id: 'session', examId: exam.id, candidateId: 'owner', status: 'IN_EXAM', approvedAt: exam.startAt,
    desktopTokenHash: token.tokenHash, revokedAt: null as Date | null, exam, candidate: { id: 'owner', startedAt: null } };
  replace(t, prisma.systemSetting, 'findUnique', async ({ where }: any) => where.key === 'hydro'
    ? { value: { baseUrl: 'https://judge.example.org', apiKey: 'test-only', problemDomainId: 'Problems' } }
    : null);
  const unexpectedRead = async (_query: unknown) => assert.fail('unexpected query outside the configured scoring snapshot or history scope');
  const history = { candidate: { findMany: unexpectedRead }, contestSubmission: { findMany: unexpectedRead } };
  replace(t, prisma.candidate, 'findMany', (query: unknown) => history.candidate.findMany(query));
  replace(t, prisma.contestSubmission, 'findMany', (query: unknown) => history.contestSubmission.findMany(query));
  const tx = { candidate: { findMany: unexpectedRead }, contestSubmission: { findMany: unexpectedRead } };
  function snapshot(readExam: (examId: string) => typeof exam = () => exam) {
    replace(t, prisma, '$transaction', async (operation: (tx: object) => Promise<unknown>, options: { isolationLevel: string }) => {
      assert.equal(options.isolationLevel, 'RepeatableRead');
      return operation({
        exam: { findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
          const current = readExam(where.id);
          assert.equal(current.id, where.id);
          return current;
        } },
        ...tx,
      });
    });
  }
  function authorization(read: (id: string) => typeof session = () => session) {
    replace(t, prisma, '$queryRaw', async (sql: TemplateStringsArray, keys: { values: string[] }) => {
      assert.doesNotMatch(sql.join('?'), /c\.password|s\.monitoringAlertState|p\.content|e\.rules|e\.novaJudgeApiKey/i);
      return keys.values.map(requestedId => {
        const s = read(requestedId);
        return { ...s.exam, requestedId, desktopTokenHash: s.desktopTokenHash, revokedAt: s.revokedAt,
          status: s.status, approvedAt: s.approvedAt, startedAt: s.candidate.startedAt, publicTest: false };
      });
    });
  }
  return { exam, session, snapshot, authorization, tx, history };
}

function request(auth = token.token, input: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/client/contest/submissions', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-proctor-session-token': auth },
    body: JSON.stringify({ sessionId: 'session', ...input }) });
}

test('30 simultaneous history polls read local results without judge calls or database writes', async t => {
  const { exam, session, history } = fixture(t);
  const queries: any[] = [];
  const authentication: any[] = [];
  replace(t, prisma.clientSession, 'findUnique', async (query: any) => {
    authentication.push(query);
    return { ...session, exam: { ...exam, contestRule: 'KS' } };
  });
  replace(t, history.contestSubmission, 'findMany', async (query: any) => { queries.push(query); return [row]; });
  replace(t, prisma.contestSubmission, 'updateMany', async () => { assert.fail('history poll must never write'); });
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('history poll must not wait for the judge'); });
  const responses = await Promise.all(Array.from({ length: 30 }, () => submissions(request())));
  assert.equal(queries.length, 30, 'private history is fetched exactly once per poll');
  for (const response of responses) {
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data[0].code, row.code);
    assert.equal(data[0].canViewDetail, true);
    assert.equal(data[0].score, null, 'KS score visibility remains enforced');
  }
  assert.ok(queries.every(query => query.where.candidateId === 'owner'));
  assert.ok(authentication.every(query => query.include.exam.include.problems.select.content === undefined));
  assert.ok(authentication.every(query => query.include.exam.include.problems.select.config === undefined));
  assert.equal(authentication.length, 30, 'every poll still validates fresh session/token state');
});

test('default history never loads or exposes other candidates for any scoring rule', async t => {
  const { exam, session, history } = fixture(t);
  let contestRule = 'IOI';
  replace(t, prisma.clientSession, 'findUnique', async () => ({ ...session, exam: { ...exam, contestRule } }));
  replace(t, history.contestSubmission, 'findMany', async (query: any) => {
    assert.deepEqual(query.where, { examId: exam.id, candidateId: 'owner' });
    return [row];
  });
  replace(t, history.candidate, 'findMany', async () => { assert.fail('private history must not scan other candidates'); });
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('unexpected remote call'); });
  for (contestRule of ['IOI', 'OI', 'XCPC', 'ACM', 'GPLT', 'LANQIAO', 'KS']) {
    const response = await submissions(request());
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].id, row.id);
    assert.equal(data[0].canViewDetail, true);
    assert.equal(data[0].isOwn, true);
  }
});

test('revoked and invalid tokens cannot query history after a successful poll', async t => {
  const { session, history } = fixture(t);
  let revoked = false;
  replace(t, prisma.clientSession, 'findUnique', async () => ({ ...session, revokedAt: revoked ? new Date() : null }));
  let reads = 0;
  replace(t, history.contestSubmission, 'findMany', async () => { reads++; return []; });
  assert.equal((await submissions(request())).status, 200);
  const before = reads;
  revoked = true;
  assert.equal((await submissions(request())).status, 401);
  revoked = false;
  assert.equal((await submissions(request('wrong-token'))).status, 401);
  assert.equal(reads, before);
});

test('leaderboards query scoring fields without reading source code or identity credentials', async t => {
  const { session, snapshot, authorization, tx } = fixture(t);
  snapshot();
  authorization();
  replace(t, tx.candidate, 'findMany', async (query: any) => {
    assert.equal(query.select.password, undefined);
    return [{ id: 'owner', examNumber: '001', name: 'Owner', teamName: null }];
  });
  replace(t, tx.contestSubmission, 'findMany', async (query: any) => {
    assert.equal(query.select.code, undefined);
    assert.equal(query.select.testCases, undefined);
    return [{ ...row, status: 1, score: 100 }];
  });
  const response = await leaderboard(request());
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.rows[0].score, 100);
});

test('candidate history and leaderboard APIs preserve percentages for non-100 Hydro problems', async t => {
  const { exam, session, snapshot, authorization, tx, history: historyReads } = fixture(t);
  const weightedExam = { ...exam, problems: [{ ...exam.problems[0], hydroScore: 75, scorePercent: 25, score: 25 }] };
  snapshot(() => weightedExam);
  authorization(() => ({ ...session, exam: weightedExam }));
  replace(t, prisma.clientSession, 'findUnique', async (query: any) => {
    assert.equal(query.include.exam.include.problems.select.scorePercent, true);
    return { ...session, exam: weightedExam };
  });
  replace(t, tx.candidate, 'findMany', async () => [{ id: 'owner', examNumber: '001', name: 'Owner', teamName: null }]);
  const weightedSubmissions = async () => [{ ...row, status: 2, score: 68 }];
  replace(t, historyReads.contestSubmission, 'findMany', weightedSubmissions);
  replace(t, tx.contestSubmission, 'findMany', weightedSubmissions);
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('score reads must use the stored Hydro points'); });
  const history = await submissions(request());
  const board = await leaderboard(request());
  assert.equal(history.status, 200);
  assert.equal(board.status, 200);
  assert.equal((await history.json()).data[0].score, 22.67);
  const ranked = (await board.json()).data.rows[0];
  assert.equal(ranked.score, 22.67);
  assert.deepEqual(ranked.problemScores, [22.67]);
});

test('30 overlapping leaderboard polls share database reads and still authenticate every caller', async t => {
  const { session, snapshot, authorization, tx } = fixture(t);
  snapshot();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let authentications = 0, candidateReads = 0, submissionReads = 0, score = 25;
  authorization(() => { authentications++; return session; });
  replace(t, tx.candidate, 'findMany', async () => {
    candidateReads++;
    return [{ id: 'owner', examNumber: '001', name: 'Owner', teamName: null }];
  });
  replace(t, tx.contestSubmission, 'findMany', async () => {
    submissionReads++;
    return [{ ...row, status: 2, score }];
  });
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('leaderboard must never wait on Hydro'); });
  async function pollScore(sessionId = 'session') {
    const response = await leaderboard(request(token.token, { sessionId }));
    assert.equal(response.status, 200);
    return (await response.json()).data.rows[0].score;
  }
  const scores = await Promise.all(Array.from({ length: 30 }, (_, i) => pollScore('poll-' + i)));
  assert.deepEqual(scores, Array(30).fill(25));
  assert.equal(authentications, 30);
  assert.equal(candidateReads, 1);
  assert.equal(submissionReads, 1);
  score = 75;
  t.mock.timers.tick(499);
  assert.equal(await pollScore(), 25, 'the completed snapshot stays stable inside the window');
  assert.equal(candidateReads, 1);
  assert.equal(submissionReads, 1);
  t.mock.timers.tick(1);
  assert.equal(await pollScore(), 75, 'the next poll reads a fresh snapshot after 500 ms');
  assert.equal(authentications, 32);
  assert.equal(candidateReads, 2);
  assert.equal(submissionReads, 2);
});

test('historical and live boards share a snapshot only within one visibility policy', async t => {
  const { exam, session, snapshot, authorization, tx } = fixture(t);
  const startAt = new Date(Date.now() - 120_000);
  const at = (seconds: number) => new Date(+startAt + seconds * 1000);
  const frozenExam = { ...exam, contestRule: 'XCPC', startAt, scoreboardFrozenAt: at(30),
    problems: [...exam.problems, { ...exam.problems[0], id: 'objective', order: 1, problemType: 'objective' }] };
  let currentExam = { ...frozenExam, showObjectiveScore: false };
  snapshot(() => currentExam);
  const firstAuthorizations = gate();
  const changedAuthorization = gate();
  let authentications = 0;
  authorization(() => {
    if (++authentications === 2) firstAuthorizations.resolve();
    if (authentications === 3) changedAuthorization.resolve();
    return { ...session, exam: currentExam };
  });
  let reads = 0;
  const firstSnapshot = gate();
  const releaseFirst = gate();
  replace(t, tx.candidate, 'findMany', async () => {
    if (!currentExam.showObjectiveScore) {
      firstSnapshot.resolve();
      await releaseFirst.promise;
    }
    return [{ id: 'owner', examNumber: '001', name: 'Owner', teamName: null }];
  });
  replace(t, tx.contestSubmission, 'findMany', async () => {
    reads++;
    return [
      { ...row, id: 'late-ac', status: 1, score: 100, createdAt: at(50) },
      { ...row, id: 'objective-ac', problemId: 'objective', status: 1, score: 100, createdAt: at(15) },
    ];
  });
  const firstReads = [leaderboard(request(token.token, { sessionId: 'first-session', timePoint: +at(10) })), leaderboard(request())];
  await Promise.all([firstSnapshot.promise, firstAuthorizations.promise]);
  currentExam = { ...frozenExam, showObjectiveScore: true };
  const changedRead = leaderboard(request());
  await changedAuthorization.promise;
  releaseFirst.resolve();
  const [past, hidden, shown] = await Promise.all([...firstReads, changedRead]);
  assert.deepEqual([past.status, hidden.status, shown.status], [200, 200, 200]);
  const pastBoard = (await past.json()).data;
  const hiddenBoard = (await hidden.json()).data;
  const shownBoard = (await shown.json()).data;
  assert.equal(reads, 2, 'the changed visibility policy must take a separate database snapshot');
  assert.equal(pastBoard.frozen, false);
  assert.equal(pastBoard.rows[0].solved, 0);
  assert.equal(hiddenBoard.frozen, true);
  assert.equal(hiddenBoard.rows[0].solved, 0);
  assert.equal(hiddenBoard.rows[0].cells[0].pending, 1);
  assert.equal(shownBoard.rows[0].solved, 1);
  assert.equal(shownBoard.rows[0].cells[1].firstBlood, true);
});

test('unavailable OI and pre-start snapshots skip full leaderboard scans', async t => {
  const { exam, session, snapshot, authorization, tx } = fixture(t);
  let currentExam = { ...exam, contestRule: 'OI' };
  snapshot(() => { assert.fail('hidden leaderboard must not open a scoring transaction'); });
  authorization(() => ({ ...session, exam: currentExam }));
  replace(t, tx.candidate, 'findMany', async () => { assert.fail('hidden leaderboard must not load all candidates'); });
  replace(t, tx.contestSubmission, 'findMany', async () => { assert.fail('hidden leaderboard must not load all submissions'); });
  assert.equal((await (await leaderboard(request())).json()).data.available, false);
  currentExam = { ...exam, contestRule: 'IOI' };
  const beforeStart = await leaderboard(request(token.token, { timePoint: +exam.startAt - 1 }));
  assert.equal((await beforeStart.json()).data.available, false);
});

test('failed leaderboard reads are released and session revocation takes effect before the next read', async t => {
  const { session, snapshot, authorization, tx } = fixture(t);
  snapshot();
  let failed = true, revoked = false, reads = 0;
  authorization(() => ({ ...session, revokedAt: revoked ? new Date() : null }));
  replace(t, tx.candidate, 'findMany', async () => []);
  replace(t, tx.contestSubmission, 'findMany', async () => {
    reads++;
    if (failed) throw new Error('transient database failure');
    return [];
  });
  assert.equal((await leaderboard(request())).status, 502);
  failed = false;
  const retry = await leaderboard(request());
  assert.equal(retry.status, 200);
  await retry.json();
  assert.equal(reads, 2, 'a failed request cannot poison later polls');
  revoked = true;
  assert.equal((await leaderboard(request())).status, 401);
  assert.equal(reads, 2, 'revoked sessions never reach shared scoring data');
});

test('concurrent leaderboards from separate exams cannot share scoring inputs', async t => {
  const { exam, session, snapshot, authorization, tx } = fixture(t);
  snapshot(id => ({ ...exam, id }));
  authorization(id => ({ ...session, examId: id, exam: { ...exam, id } }));
  replace(t, tx.candidate, 'findMany', async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return [{ id: 'owner', examNumber: '001', name: 'Owner', teamName: null }];
  });
  const scopes: string[] = [];
  replace(t, tx.contestSubmission, 'findMany', async ({ where }: any) => {
    scopes.push(where.examId);
    return [{ ...row, status: 2, score: where.examId === 'first-exam' ? 10 : 90 }];
  });
  const responses = await Promise.all(['first-exam', 'second-exam'].map(sessionId => leaderboard(request(token.token, { sessionId }))));
  assert.deepEqual(await Promise.all(responses.map(async response => (await response.json()).data.rows[0].score)), [10, 90]);
  assert.deepEqual(scopes.sort(), ['first-exam', 'second-exam']);
});
