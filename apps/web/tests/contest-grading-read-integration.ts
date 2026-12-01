import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { gradingSubmissions } from '../src/lib/contest-grading-read';
import { compareSubmissionOrder } from '../src/lib/contest-rules';

const qaUrl = process.env.PERFORMANCE_TEST_DATABASE_URL;
assert.ok(qaUrl, 'Set PERFORMANCE_TEST_DATABASE_URL to a disposable local MySQL database');
const database = new URL(qaUrl);
assert.equal(database.protocol, 'mysql:');
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/proctor_[a-z_]*qa(?:_[a-z_]+)?$/);
const prisma = new PrismaClient({ datasourceUrl: qaUrl });
const marker = randomUUID();
const startAt = new Date('2026-11-01T00:00:00.000Z');
const time = (offset: number) => new Date(+startAt + offset);
const now = time(1000);
const endAt = time(2000);
const exam = await prisma.exam.create({ data: {
  name: marker, examCode: marker.slice(0, 9), platform: 'HYDRO', contestType: 'INDIVIDUAL', contestRule: 'KS',
  startAt, latestStartAt: startAt, endAt, durationMinutes: 1, platformBaseUrl: '', platformContestId: marker,
  rules: '', problems: { create: [0, 1, 2].map(order => ({ order, hydroProblemId: String(order), title: 'fixture', content: '' })) },
  candidates: { create: Array.from({ length: 12 }, (_, i) => ({ examNumber: String(i), seatNo: String(i), password: 'fixture-only' })) },
}, include: { problems: true, candidates: true } });
try {
  let seq = 0;
  const rows = exam.candidates.flatMap(candidate => exam.problems.flatMap(problem =>
    Array.from({ length: 50 }, (_, i) => ({
      id: marker + (++seq), examId: exam.id, candidateId: candidate.id, problemId: problem.id, lang: 'cpp',
      code: 'x'.repeat(512) + i, score: 100, status: 1, createdAt: time(i * 10),
      statusText: 'Accepted', manualScore: null as number | null, manualScoreUpdatedAt: null as Date | null,
    }))));
  const cell = rows[0];
  // a/z sort before Z/zeta under some default collations. Binary order must
  // agree with JS when different IDs have the same createdAt.
  rows.push(
    { ...cell, id: marker + '-Za', createdAt: now },
    { ...cell, id: marker + '-ab', status: 22, statusText: 'Waiting', score: 0, createdAt: now },
    { ...cell, id: marker + '-cancel', status: 30, createdAt: now },
    { ...cell, id: marker + '-before', createdAt: time(-1) },
    { ...cell, id: marker + '-after', createdAt: time(1001) },
    { ...cell, id: marker + '-end', createdAt: endAt },
    { ...rows[50], id: marker + '-manual', createdAt: now, manualScore: 32.5, manualScoreUpdatedAt: now },
  );
  await prisma.contestSubmission.createMany({ data: rows });
  for (const cutoff of [now, time(3000)]) {
    const valid = rows.filter(r => r.status !== 30 && r.createdAt >= startAt && r.createdAt < endAt && r.createdAt <= cutoff);
    const expected = new Map(valid.sort(compareSubmissionOrder).map(r => [r.candidateId + '/' + r.problemId, r]));
    const result = await prisma.$transaction(tx => gradingSubmissions(tx, exam.id, exam, cutoff), { isolationLevel: 'RepeatableRead' });
    assert.equal(result.length, expected.size);
    for (const row of result) {
      const { examId: _, ...wanted } = expected.get(row.candidateId + '/' + row.problemId)!;
      assert.deepEqual(row, wanted);
    }
    console.log(JSON.stringify({ validHistory: valid.length, gradingRows: result.length }));
  }
} finally {
  await prisma.exam.delete({ where: { id: exam.id } });
  await prisma.$disconnect();
}
