import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { prisma } from '../src/lib/db';
import { buildExamPaperArchive, preparePaperProblems } from '../src/lib/exam-paper-export';

type Problem = Parameters<typeof preparePaperProblems>[0][number];
function problem(id: string, content: string, overrides: Partial<Problem> = {}): Problem {
  return { id, order: 0, label: 'A', title: id, nativeRevisionId: null, content, html: false,
    problemType: 'default', config: {}, hydroScore: 100, score: 100, files: [], ...overrides };
}
function answer(problemId: string, code: string, score: number) {
  return { id: 'run', candidateId: 'candidate', problemId, lang: 'cpp', status: 1, statusText: null,
    score, code, createdAt: new Date(), testCases: [], subtasks: {} };
}
const imageName = 'file://chart.webp';
const imageUrl = 'data:image/webp;base64,QUFBQQ==';
class CountedAssets extends Map<string, string> {
  reads = 0;
  override get(key: string) { this.reads++; return super.get(key); }
}

test('shared problem statements retain per-candidate code, manual scores and missing submissions', () => {
  const item = problem('program', JSON.stringify({ en: 'Other language', zh: '## 样例\n\n![chart](file://chart.webp)\n\n```input1\n1\n```\n\n```output1\n2\n```' }));
  const files = new CountedAssets([[imageName, imageUrl]]);
  const assets = new Map([[item.id, files]]);
  const render = preparePaperProblems([item], assets, 'KS');
  const first = render(new Map([[item.id, { ...answer(item.id, 'int alice = 2;', 90), manualScore: 48 }]]));
  assert.match(first, /alice/);
  assert.match(first, /48\.00 \/ 100/);
  assert.match(first, /样例 1/);
  assert.match(first, /data:image\/webp;base64,QUFBQQ==/);
  const afterFirst = files.reads;
  assert.ok(afterFirst > 0);
  const second = render(new Map([[item.id, answer(item.id, 'int bob = 1;', 25)]]));
  const empty = render(new Map());
  assert.match(second, /bob/);
  assert.match(second, /25\.00 \/ 100/);
  assert.doesNotMatch(second, /alice|48\.00 \/ 100/);
  assert.match(empty, /未提交/);
  assert.doesNotMatch(empty, /alice|bob/);
  assert.equal(files.reads, afterFirst);
  const renderWithoutCache = preparePaperProblems([item], assets, 'KS', 0);
  assert.equal(renderWithoutCache(new Map()), empty);
  const afterMiss = files.reads;
  assert.equal(renderWithoutCache(new Map()), empty);
  assert.ok(files.reads > afterMiss);
});

test('objective choices reuse static markup while preserving ID and positional scores, duplicates and escaped fill-ins', () => {
  const item = problem('objective', '选择\n{{select(8)}}\n- A. ![chart](file://chart.webp)\n- B. **其他**\n\n{{input(9)}}\n\n{{multiselect(20)}}\n- A. 甲\n- B. 乙\n', {
    problemType: 'objective', config: { answers: { 8: ['A', 12], 9: ['参考', 20], 20: [['A', 'B'], 5] } },
  });
  const files = new CountedAssets([[imageName, imageUrl]]);
  const render = preparePaperProblems([item], new Map([[item.id, files]]), 'KS');
  const first = render(new Map([[item.id, {
    ...answer(item.id, '8: A\n9: <private>\n20: [A,B]', 40),
    testCases: [{ subtaskId: '8', score: 12 }, { score: 18 }, { subtaskId: '8', score: 99 }],
    subtasks: { 20: { score: 5 } },
  }]]));
  assert.match(first, /class="fill-answer">&lt;private&gt;/);
  assert.match(first, /考生答案：<strong>A、B</);
  assert.match(first, /<b>12\.00 分/);
  assert.match(first, /<b>18\.00 分/);
  assert.match(first, /<b>99\.00 分/); // positional fallback for question 20
  const afterFirst = files.reads;
  assert.ok(afterFirst > 0);
  const second = render(new Map([[item.id, answer(item.id, '8: B\n9: different', 0)]]));
  assert.match(second, /class="fill-answer">different/);
  assert.doesNotMatch(second, /private|<b>12\.00 分|<b>18\.00 分|<b>99\.00 分/);
  assert.equal(files.reads, afterFirst);
});

test('same asset names stay scoped to their problem and archive; HTML and legacy objective answers stay sanitized', () => {
  const content = '<p>示意图</p><img src="file://chart.webp"><script>BAD_SCRIPT()</script>';
  const first = problem('one', content, { html: true });
  const second = problem('two', content, { html: true, problemType: 'submit_answer' });
  const png = 'data:image/webp;base64,QkJCQg==';
  const render = preparePaperProblems([first, second], new Map([
    [first.id, new Map([[imageName, imageUrl]])], [second.id, new Map([[imageName, png]])],
  ]), 'KS');
  const candidate = new Map([[second.id, answer(second.id, '<legacy>', 8)]]);
  const html = render(candidate);
  assert.match(html, /QUFBQQ==/);
  assert.match(html, /QkJCQg==/);
  assert.doesNotMatch(html, /BAD_SCRIPT|<script/i);
  assert.match(html, /&lt;legacy&gt;/);
  assert.doesNotMatch(render(new Map()), /legacy/);
  const other = preparePaperProblems([first], new Map(), 'KS');
  assert.doesNotMatch(other(candidate), /QUFBQQ==|QkJCQg==|legacy/);
});

test('an empty exam exports the workbook without reading candidate sessions or preparing PDF assets', async t => {
  const when = new Date('2026-01-01T00:00:00Z');
  const archived = problem('unavailable', '![chart](file://chart.webp)', { nativeRevisionId: 'unavailable', files: ['chart.webp'] });
  const findExam = prisma.exam.findUnique, findSubmissions = prisma.contestSubmission.findMany;
  t.after(() => {
    Object.assign(prisma.exam, { findUnique: findExam });
    Object.assign(prisma.contestSubmission, { findMany: findSubmissions });
  });
  Object.assign(prisma.exam, { findUnique: async ({ select }: { select: {
    candidates: { select: Record<string, unknown> }; problems: { select: Record<string, unknown> };
  } }) => {
    assert.equal(select.candidates.select.sessions, undefined);
    assert.equal(select.candidates.select.password, undefined);
    assert.equal(select.problems.select.content, true);
    return { name: 'empty', startAt: when, latestStartAt: when, endAt: when, durationMinutes: 60,
      contestRule: 'KS', candidates: [], problems: [archived] };
  } });
  Object.assign(prisma.contestSubmission, { findMany: async () => [] });
  const archive = await buildExamPaperArchive('empty');
  try {
    assert.equal(archive.candidateCount, 0);
    const zip = await JSZip.loadAsync(await new Response(archive.body).arrayBuffer());
    assert.deepEqual(Object.keys(zip.files), ['最终成绩.xlsx']);
  } finally {
    await archive.dispose();
  }
  await assert.rejects(buildExamPaperArchive('aborted', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
