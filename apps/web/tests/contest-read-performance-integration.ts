import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { setTimeout as delay } from 'node:timers/promises';

// Use the disposable performance database. An optional production fixture
// server at PERFORMANCE_QA_BASE exercises cookie auth and administrator reads.
const database = new URL(process.env.DATABASE_URL || '');
assert.equal(database.hostname, '127.0.0.1');
assert.equal(database.pathname, '/proctor_performance_qa');
const base = process.env.PERFORMANCE_QA_BASE;
if (base) assert.ok(['localhost', '127.0.0.1'].includes(new URL(base).hostname));
const candidateCount = Number(process.env.PERFORMANCE_TEST_CANDIDATES || 30);
assert.ok([30, 200].includes(candidateCount));
const marker = `contest-read-qa-${crypto.randomUUID()}`;
const users: string[] = [];
let examId = '';
let candidateReads = 0, submissionReads = 0, queries = 0;
const client = new PrismaClient({ datasourceUrl: database.href, log: [{ level: 'query', emit: 'event' }] });
client.$on('query', () => { queries++; });
const prisma = client.$extends({ query: {
  candidate: { findMany({ args, query }) { candidateReads++; return query(args); } },
  contestSubmission: { findMany({ args, query }) { submissionReads++; return query(args); } },
} });
Object.assign(globalThis, { prisma });
const { createClientSessionToken } = await import('../src/lib/client-auth');
const { createSessionToken } = await import('../src/lib/auth');
const { PUBLIC_TEST_MARKER } = await import('../src/lib/public-test');
const { POST: leaderboard } = await import('../src/app/api/client/contest/leaderboard/route');
const originalFetch = globalThis.fetch;

async function main() {
  const startAt = new Date(Date.now() - 60_000);
  const exam = await prisma.exam.create({ data: {
    name: marker, examCode: crypto.randomBytes(5).toString('hex'),
    startAt, latestStartAt: startAt, endAt: new Date(Date.now() + 3600_000), durationMinutes: 60,
    platform: 'HYDRO', platformBaseUrl: 'http://127.0.0.1:1', platformContestId: 'local',
    contestType: 'INDIVIDUAL', contestRule: 'IOI', published: true,
    showTestCaseCount: true, showObjectiveScore: true, rules: '',
    problems: { create: { order: 0, hydroProblemId: '1', title: 'Load fixture', content: 'statement'.repeat(16_000) } },
  }, include: { problems: true } });
  examId = exam.id;
  const candidates = await Promise.all(Array.from({ length: candidateCount }, (_, index) => prisma.candidate.create({ data: {
    examId, examNumber: String(index).padStart(3, '0'), password: 'qa-only', name: `Candidate ${index}`, seatNo: String(index + 1),
  } })));
  const sessions = await Promise.all(candidates.map(async candidate => {
    const credentials = createClientSessionToken();
    const session = await prisma.clientSession.create({ data: {
      examId, candidateId: candidate.id, desktopDeviceId: `${marker}-${candidate.id}`,
      desktopTokenHash: credentials.tokenHash, approvedAt: startAt, startedAt: startAt, status: 'IN_EXAM',
    } });
    return { session, token: credentials.token };
  }));
  const rows = candidates.flatMap((candidate, candidateIndex) => Array.from({ length: 10 }, (_, index) => ({
    id: `${marker}-${candidateIndex}-${index}`, examId, candidateId: candidate.id, problemId: exam.problems[0].id,
    actorKey: candidate.examNumber, candidateExamNumber: candidate.examNumber,
    lang: 'cpp', code: `${candidate.id}\n${'x'.repeat(8 * 1024)}`,
    status: candidateIndex === 0 && index === 9 ? 22 : 1,
    statusText: candidateIndex === 0 && index === 9 ? 'Waiting' : 'Accepted',
    score: candidateIndex === 0 && index === 9 ? 0 : 100,
    hydroRecordId: `${marker}-remote-${candidateIndex}-${index}`,
    judgeAt: candidateIndex === 0 && index === 9 ? null : new Date(),
    testCases: [], subtasks: {}, createdAt: new Date(+startAt + (index + 1) * 1000),
  })));
  for (let off = 0; off < rows.length; off += 100) await prisma.contestSubmission.createMany({ data: rows.slice(off, off + 100) });
  queries = 0;
  candidateReads = 0;
  submissionReads = 0;
  let remoteCalls = 0;
  globalThis.fetch = async () => { remoteCalls++; throw new Error('Hydro is intentionally offline'); };
  const request = (input: typeof sessions[number], timePoint?: number) => new Request('http://localhost/api/client/contest/leaderboard', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-proctor-session-token': input.token },
    body: JSON.stringify({ sessionId: input.session.id, timePoint }),
  });
  const timings: number[] = [];
  const started = performance.now();
  await Promise.all(sessions.map(async input => {
    const began = performance.now();
    const response = await leaderboard(request(input));
    assert.equal(response.status, 200, await response.clone().text());
    const { data } = await response.json();
    timings.push(performance.now() - began);
    assert.equal(data.rows.length, candidateCount);
    assert.ok(data.rows.every((row: any) => row.score === 100));
  }));
  assert.equal(remoteCalls, 0);
  assert.ok(queries < candidateCount, 'simultaneous authorization and scoring reads must be batched');
  assert.ok(candidateReads > 0 && candidateReads < 30 && submissionReads > 0 && submissionReads < 30, 'overlapping polls must coalesce actual database reads');
  timings.sort((a, b) => a - b);
  console.log(JSON.stringify({ candidates: candidateCount, submissions: rows.length, pool: database.searchParams.get('connection_limit'), queries, durationMs: Math.round(performance.now() - started),
    successfulPolls: timings.length, candidateReads, submissionReads, p50Ms: Math.round(timings[Math.ceil(candidateCount * 0.50) - 1]), p95Ms: Math.round(timings[Math.ceil(candidateCount * 0.95) - 1]), remoteCalls }));

  await prisma.contestSubmission.updateMany({ where: { examId, candidateId: candidates[0].id, status: 1 }, data: { score: 50 } });
  // Scoring snapshots live for 500 ms. Revocation is checked on every request.
  await delay(550);
  const updated = (await (await leaderboard(request(sessions[0]))).json()).data;
  assert.equal(updated.rows.find((row: any) => row.username === candidates[0].examNumber).score, 50);
  // An already encoded board must follow a new scoring policy immediately.
  const problem = exam.problems[0];
  await prisma.examProblem.update({ where: { id: problem.id }, data: { problemType: 'objective' } });
  await prisma.exam.update({ where: { id: exam.id }, data: { showObjectiveScore: false } });
  const readBoard = async (timePoint?: number) => (await (await leaderboard(request(sessions[0], timePoint))).json()).data;
  assert.ok((await readBoard()).rows.every((row: { score: number }) => row.score === 0));
  await prisma.exam.update({ where: { id: exam.id }, data: { showObjectiveScore: true } });
  assert.equal((await readBoard()).rows.find((row: { username: string }) => row.username === candidates[0].examNumber).score, 50);
  await prisma.exam.update({ where: { id: exam.id }, data: { contestRule: 'XCPC', scoreboardFrozenAt: new Date(+startAt + 500) } });
  const frozen = await readBoard();
  assert.equal(frozen.frozen, true);
  assert.ok(frozen.rows.every((row: { solved: number }) => row.solved === 0));
  assert.equal((await readBoard(+startAt + 100)).frozen, false);

  await prisma.exam.update({ where: { id: exam.id }, data: { published: false } });
  assert.equal((await leaderboard(request(sessions[0]))).status, 403);
  await prisma.exam.update({ where: { id: exam.id }, data: { published: true, platform: 'HYDRO_BROWSER' } });
  assert.equal((await leaderboard(request(sessions[0]))).status, 403);
  await prisma.exam.update({ where: { id: exam.id }, data: { platform: 'HYDRO', contestRule: 'IOI', scoreboardFrozenAt: null } });
  await prisma.examProblem.update({ where: { id: problem.id }, data: { problemType: 'default' } });

  const sessionId = sessions[0].session.id;
  await prisma.clientSession.update({ where: { id: sessionId }, data: { approvedAt: null } });
  assert.equal((await leaderboard(request(sessions[0]))).status, 403);
  await prisma.clientSession.update({ where: { id: sessionId }, data: { approvedAt: startAt, startedAt: new Date() } });
  await prisma.exam.update({ where: { id: exam.id }, data: { flexible: true, durationMinutes: 1 } });
  await prisma.candidate.update({ where: { id: candidates[0].id }, data: { startedAt: new Date(Date.now() - 120_000) } });
  assert.deepEqual(await readBoard(), { available: false, rows: [] }, 'the original candidate start time controls the personal deadline');
  await prisma.candidate.update({ where: { id: candidates[0].id }, data: { startedAt: null } });
  await prisma.exam.update({ where: { id: exam.id }, data: { flexible: false, durationMinutes: 60 } });

  // A running optional HTTP fixture may own the public-test marker. Only
  // exercise this case when the disposable test can own the marker itself.
  const inserted = await prisma.systemSetting.createMany({ data: { key: PUBLIC_TEST_MARKER, value: { examId } }, skipDuplicates: true });
  if (inserted.count) {
    try {
      assert.deepEqual(await readBoard(), { available: false, rows: [] });
      await prisma.systemSetting.update({ where: { key: PUBLIC_TEST_MARKER }, data: { value: { examId: examId.toUpperCase() } } });
      assert.equal((await readBoard()).rows.length, candidateCount, 'the public-test marker uses exact string identity');
    } finally {
      await prisma.systemSetting.delete({ where: { key: PUBLIC_TEST_MARKER } });
    }
  }

  const pair = [sessions[0], { ...sessions[0], token: sessions[1].token }];
  assert.deepEqual(await Promise.all(pair.map(async input => (await leaderboard(request(input))).status)), [200, 401],
    'two requests for the same session must verify their own tokens');
  const alias = { ...sessions[0], session: { ...sessions[0].session, id: sessions[0].session.id.toUpperCase() } };
  const aliasMatches = await prisma.clientSession.findUnique({ where: { id: alias.session.id }, select: { id: true } });
  assert.equal((await leaderboard(request(alias))).status, aliasMatches ? 200 : 404, 'preserve MySQL session ID collation');
  await prisma.clientSession.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
  assert.equal((await leaderboard(request(sessions[0]))).status, 401);
  globalThis.fetch = originalFetch;

  if (base) {
    const admin = await prisma.user.create({ data: { username: `${marker}-admin`, role: 'SUPER_ADMIN' } });
    users.push(admin.id);
    const outsider = await prisma.user.create({ data: { username: `${marker}-outsider`, role: 'ADMIN' } });
    users.push(outsider.id);
    const headers = { cookie: `cwnupaa_proctor_session=${createSessionToken(admin)}` };
    const outsiderHeaders = { cookie: `cwnupaa_proctor_session=${createSessionToken(outsider)}` };
    const path = `/api/exams/${examId}`;
    const responses = await Promise.all(Array.from({ length: 5 }, () => fetch(`${base}${path}/submissions`, { headers })));
    for (const response of responses) {
      assert.equal(response.status, 200, await response.clone().text());
      const { data } = await response.json();
      assert.equal(data.length, rows.length);
      assert.equal(data.find((row: any) => row.id === rows[9].id).code, rows[9].code);
      assert.equal(data.find((row: any) => row.id === rows[9].id).status, 22);
    }
    const patch = (endpoint: string, body: object) => fetch(base + path + endpoint, {
      method: 'PATCH', headers: { ...headers, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const changed = await patch('', { contestRule: 'KS' });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.equal((await changed.json()).data.contestRule, 'KS');
    assert.equal((await fetch(base + path + '/grading', { headers })).status, 403);
    const ended = await patch('', { durationMinutes: 1 });
    assert.equal(ended.status, 200, await ended.clone().text());
    await prisma.candidate.update({ where: { id: candidates[0].id }, data: { ranked: false } });
    const grading = await fetch(`${base}${path}/grading`, { headers });
    assert.equal(grading.status, 200, await grading.clone().text());
    const { data } = await grading.json();
    assert.equal(data.rows.length, candidateCount);
    const latest = data.rows.find((row: any) => row.candidate.id === candidates[0].id).cells[0];
    assert.equal(latest.submissionId, rows[9].id);
    assert.equal(latest.status, 22, 'latest pending KS submission cannot fall back to an older score');
    assert.equal(latest.code, rows[9].code);
    const grade = (submissionId: string, score: number | null) => patch('/grading', { submissionId, score });
    assert.equal((await grade(rows[8].id, 75)).status, 409);
    for (const score of [72.25, 0, null]) {
      const saved = await grade(latest.submissionId, score);
      assert.equal(saved.status, 200, await saved.clone().text());
      const reread: Response = await fetch(base + path + '/grading', { headers });
      assert.equal(reread.status, 200);
      const row = (await reread.json()).data.rows.find((item: any) => item.candidate.id === candidates[0].id);
      assert.equal(row.rank, null);
      assert.equal(row.cells[0].manualScore, score);
      assert.equal(row.totalScore, score ?? row.cells[0].systemScore);
    }
    await prisma.examProblem.update({ where: { id: problem.id }, data: { problemType: 'objective' } });
    assert.equal((await grade(latest.submissionId, 1)).status, 400);
    const submissionPage = async (params: Record<string, string>) => {
      const url = base + path + '/submissions?' + new URLSearchParams({ view: 'page', ...params });
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).data as { rows: { id: string; candidate: { studentId: string | null } }[]; next: Record<string, string> | null };
    };
    const otherProblem = await prisma.examProblem.create({ data: { examId, order: 1, hydroProblemId: '2', title: 'Other', content: '' } });
    await prisma.contestSubmission.update({ where: { id: rows[0].id }, data: { problemId: otherProblem.id } });
    await prisma.candidate.update({ where: { id: candidates[0].id },
      data: { name: '测试考生', studentId: '0012_34', teamMembers: '张三、李四', teamMemberStudentIds: 'ID%5、ID\\6' } });
    for (const q of ['试考', '0012', '张三', 'ID%5', '%', '_', '\\']) {
      const page = await submissionPage({ q, problemId: problem.id });
      assert.deepEqual(page.rows.map(row => row.id).sort(), rows.slice(1, 10).map(row => row.id).sort());
      assert.ok(page.rows.every(row => row.candidate.studentId === '0012_34'));
    }
    assert.deepEqual((await submissionPage({ problemId: otherProblem.id })).rows.map(row => row.id), [rows[0].id]);
    assert.equal((await submissionPage({ q: 'Candidate', problemId: otherProblem.id })).rows.length, 0);
    const pendingFilters = { q: '0012_34', problemId: problem.id, status: 'pending' };
    assert.deepEqual((await submissionPage(pendingFilters)).rows.map(row => row.id), [rows[9].id]);
    assert.equal((await submissionPage({ ...pendingFilters, problemId: otherProblem.id })).rows.length, 0);
    assert.equal((await submissionPage({ ...pendingFilters, status: '1' })).rows.length, 8);
    const filters = { q: 'Candidate', problemId: problem.id, status: '1' };
    const first = await submissionPage(filters);
    assert.ok(first.next);
    const second = await submissionPage({ ...filters, ...first.next });
    assert.equal(new Set([...first.rows, ...second.rows].map(row => row.id)).size, 100);
    await prisma.exam.update({ where: { id: examId }, data: { contestRule: 'GPLT', contestType: 'TEAM' } });
    const teamName = candidates[4].examNumber;
    for (const [index, groupName] of [[1, 'A'], [2, 'A'], [3, 'B']] as const) {
      await prisma.candidate.update({ where: { id: candidates[index].id }, data: { teamName, groupName } });
    }
    await prisma.candidate.update({ where: { id: candidates[4].id }, data: { groupName: 'A' } });
    const overview = await fetch(base + path + '/overview', { headers });
    assert.equal(overview.status, 200);
    const boards = (await overview.json()).data.leaderboard.boards;
    const teamRows = boards.find((board: { key: string }) => board.key === 'team').rows;
    type TeamRow = { groupName: string; teamName: string | null; historyCandidateId: string };
    const team = teamRows.find((row: TeamRow) => row.teamName === teamName && row.groupName === 'A');
    const solo = teamRows.find((row: TeamRow) => !row.teamName && row.historyCandidateId === candidates[4].id);
    assert.ok(team && solo);
    const history = (candidateId: string, scope: string, timePoint?: number) => submissionPage({
      candidateId, scope, problemId: problem.id, ...(timePoint !== undefined ? { timePoint: String(timePoint) } : {}),
    });
    assert.deepEqual((await history(team.historyCandidateId, 'team')).rows.map(row => row.id).sort(), rows.slice(10, 30).map(row => row.id).sort());
    assert.deepEqual((await history(solo.historyCandidateId, 'team')).rows.map(row => row.id).sort(), rows.slice(40, 50).map(row => row.id).sort());
    assert.equal((await history(candidates[1].id, 'personal', +startAt + 5000)).rows.length, 5);
    await prisma.exam.update({ where: { id: examId }, data: { contestRule: 'XCPC' } });
    assert.equal((await history(candidates[1].id, 'team')).rows.length, 30);
    for (const endpoint of ['submissions', 'grading']) {
      assert.equal((await fetch(`${base}${path}/${endpoint}`, { headers: outsiderHeaders })).status, 403);
      assert.equal((await fetch(`${base}${path}/${endpoint}`)).status, 401);
    }
    console.log('PASS: production administrator submission/grading HTTP reads preserve pending results and code; unrelated administrators and unauthenticated requests are denied.');
  }
  console.log('PASS: real database concurrent leaderboard coalescing, fresh scores and immediate revocation.');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  globalThis.fetch = originalFetch;
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  if (users.length) await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});
