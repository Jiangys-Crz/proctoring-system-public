import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatScore, serializeObjectiveAnswers } from '@cwnupaa/proctor-shared';
import { compileProblemDraft, validateProblemDraft, type AuthoringQuestion } from '../src/lib/problem-authoring';
import { parseProblemAuthoringContent } from '../src/lib/problem-authoring-content';

test('imported multilingual statements edit one locale and preserve unchanged storage bytes', () => {
  const original = '  {"en":"English\\r\\nline", "zh":"# Background\\r\\n原题面","fr":"Énoncé"}\r\n';
  const content = parseProblemAuthoringContent(original);
  assert.equal(content.text, '# Background\n原题面');
  assert.equal(content.language, 'zh');
  assert.deepEqual(content.languages, ['en', 'zh', 'fr']);
  assert.equal(content.serialize('# Background\r\n原题面'), original);
  assert.deepEqual(JSON.parse(content.serialize('## 描述\r新题面')), { en: 'English\r\nline', zh: '## 描述\n新题面', fr: 'Énoncé' });
  const french = parseProblemAuthoringContent(content.serialize('新题面'), 'fr');
  assert.equal(french.text, 'Énoncé');
  assert.deepEqual(JSON.parse(french.serialize('Nouveau')), { en: 'English\r\nline', zh: '新题面', fr: 'Nouveau' });
  assert.equal(parseProblemAuthoringContent('{"metadata":"description","pt-BR":"Enunciado"}').language, 'pt-BR');
});

test('plain Markdown and JSON-quoted Markdown retain their own storage formats', () => {
  const plain = '# Title\r\n\r\n```json\r\n{"example":true}\r\n```\r\n';
  const content = parseProblemAuthoringContent(plain);
  assert.equal(content.serialize(content.text), plain);
  assert.equal(content.serialize('改写\r\n题面'), '改写\n题面');
  const wrapped = '  ' + JSON.stringify(plain) + '\n';
  const quoted = parseProblemAuthoringContent(wrapped);
  assert.equal(quoted.text, content.text);
  assert.equal(quoted.serialize(quoted.text), wrapped);
  assert.equal(quoted.serialize('改写'), '"改写"');
  assert.equal(parseProblemAuthoringContent('{"example":"test"}').text, '{"example":"test"}');
});

const question: AuthoringQuestion = {
  id: 'q', kind: 'multiple', content: '请选择符合条件的选项。', score: 5, answerText: '',
  options: [{ id: 'a', content: '甲' }, { id: 'b', content: '乙' }, { id: 'c', content: '丙' }],
  answers: ['c', 'a'],
};

test('multi-select grading policy is saved privately in a Hydro-compatible answer tuple', () => {
  const { content, configText } = compileProblemDraft({
    kind: 'objective', title: '计分测试', questions: [
      { ...question, id: 'legacy' },
      { ...question, id: 'partial', partialCredit: true },
      { ...question, id: 'strict', partialCredit: false },
    ],
  });
  assert.deepEqual(JSON.parse(configText).answers, {
    1: [['A', 'C'], 5], 2: [['A', 'C'], 5], 3: ['A,C', 5],
  });
  assert.match(content, /\{\{ multiselect\(3\) \}\}/);
  assert.doesNotMatch(content, /A,C/);
  assert.ok(validateProblemDraft({ kind: 'objective', title: '计分测试', questions: [
    { ...question, partialCredit: 'false' },
  ] }).some(issue => issue.path === 'questions.0.partialCredit'));
});

test('scores render with two decimals, including trailing zeroes and decimal ties', () => {
  assert.equal(formatScore(2.5), '2.50');
  assert.equal(formatScore(0), '0.00');
  assert.equal(formatScore(1.005), '1.01');
  assert.equal(formatScore(null), '—');
});

test('multi-select choices are submitted in option order without mutating answers or trimming fill-ins', () => {
  const answers = { 1: ['C', 'A'], 2: '  Test, a  ' };
  assert.deepEqual(JSON.parse(serializeObjectiveAnswers(answers)), { 1: ['A', 'C'], 2: '  Test, a  ' });
  assert.deepEqual(answers[1], ['C', 'A']);
});
