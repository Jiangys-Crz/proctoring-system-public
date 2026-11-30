import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import JSZip from 'jszip';
import { z } from 'zod';
import { managedProblemConfig, readProblemYaml } from '../src/lib/native-problem-config';
import { configuredProblem, readHydroProblemPackage } from '../src/lib/native-problem-package';
import { problemRevision } from '../src/lib/native-problem-revision';
import { publicProblemConfig } from '../src/lib/native-problems';
import { JudgeAuthoringSchema, parseProblemAuthoringRequest } from '../src/lib/problem-authoring-request';

const scope = 'testdata' as const;
const bytes = (content: string) => Buffer.from(content);
const existing = ['1.in', '1.ans', 'assets/dictionary.txt', 'checker.cpp', 'interactor.cpp', 'manager.cpp'];
const files = new Set(existing);

test('the five Hydro judge types preserve their own executable and data settings', () => {
  assert.deepEqual(managedProblemConfig({ checker_type: 'default' }, files), { type: 'default' });
  const special = { checker_type: 'testlib', checker: { file: 'checker.cpp', lang: 'cpp.g++17' } };
  assert.deepEqual(managedProblemConfig(special, files), { type: 'default', ...special });
  const interactive = { type: 'interactive', interactor: 'interactor.cpp', cases: [{ input: '1.in', output: '/dev/null' }] };
  assert.deepEqual(managedProblemConfig(interactive, files), interactive);
  const communication = { type: 'communication', num_processes: 2, manager: 'manager.cpp', judge_extra_files: ['assets/dictionary.txt'] };
  assert.deepEqual(managedProblemConfig(communication, files), communication);
  const answer = { type: 'submit_answer', subType: 'multi', filename: '#.txt', checker_type: 'testlib', checker: 'wcmp' };
  assert.deepEqual(managedProblemConfig(answer, files), answer);
  const objective = { type: 'objective', answers: { '1': [['A', 'B'], 10], '2-1': { correct: 30, nearly: 15 } } };
  assert.deepEqual(managedProblemConfig(objective, files), objective);
  for (const checker_type of ['strict', 'hustoj', 'lemon', 'kattis', 'syzoj', 'qduoj']) {
    assert.throws(() => managedProblemConfig({ checker_type, checker: 'checker.cpp' }, files), /只允许使用 testlib/);
  }
  assert.throws(() => managedProblemConfig({ type: 'interactive' }, files), /交互器/);
  assert.throws(() => managedProblemConfig({ type: 'communication', manager: 'missing.cpp' }, files), /不存在/);
  assert.throws(() => managedProblemConfig({ checker_type: 'testlib', checker: '../checker.cpp' }, files), /文件名无效/);
  assert.throws(() => readProblemYaml('x: &self [*self]'), /复杂/);
});

test('authoring stores a fully accepted 40-point flat case and rejects cases beyond the worker limit', () => {
  const testcase = { input: '1.in', output: '1.ans', score: 40 };
  const input = { title: 'Single case', content: 'Statement', config: { type: 'default', cases: [testcase] } };
  assert.equal(configuredProblem(input, files).score, 40);
  const many = Array.from({ length: 500 }, () => testcase);
  assert.equal((managedProblemConfig({ cases: many }, files).cases as unknown[]).length, 500);
  assert.throws(() => managedProblemConfig({ cases: [...many, testcase] }, files), /不能超过 500/);
  assert.throws(() => managedProblemConfig({ subtasks: [{ cases: many }, { cases: [testcase] }] }, files), /不能超过 500/);
});

test('the Hydro ZIP importer preserves configured tests, answer filename, and nested testdata', async () => {
  const zip = new JSZip();
  zip.file('99/problem.yaml', 'title: Answer tasks\npid: P99\n');
  zip.file('99/problem.md', '# Statement');
  zip.file('99/additional_file/sample.txt', 'public sample');
  zip.file('99/testdata/input/1.in', 'secret input');
  zip.file('99/testdata/output/1.ans', 'secret answer');
  zip.file('99/testdata/checker.cpp', 'testlib source');
  const config = {
    type: 'submit_answer', subType: 'multi', filename: 'answer#.out', checker_type: 'testlib', checker: 'checker.cpp',
    subtasks: [{ id: 1, type: 'sum', score: 37, cases: [{ input: 'input/1.in', output: 'output/1.ans' }] }],
  };
  zip.file('99/testdata/config.yml', JSON.stringify(config));
  const archive = await zip.generateAsync({ type: 'uint8array' });
  const [problem] = await readHydroProblemPackage(archive);
  assert.deepEqual(problem.config, config);
  assert.equal(problem.score, 37);
  assert.deepEqual(problem.files.map(({ scope, name }) => [scope, name]).sort(), [
    ['public', 'sample.txt'], ['testdata', 'checker.cpp'], ['testdata', 'config.yaml'], ['testdata', 'input/1.in'], ['testdata', 'output/1.ans'],
  ]);
  assert.deepEqual(publicProblemConfig(problem.config), { type: 'submit_answer', subType: 'multi', filename: 'answer#.out' });
  zip.file('99/testdata/config.yml', JSON.stringify({ ...config, checker_type: 'lemon' }));
  await assert.rejects(readHydroProblemPackage(await zip.generateAsync({ type: 'uint8array' })), /只允许使用 testlib/);
});

test('file changes add an immutable revision and reconcile all private config references', () => {
  const config = { type: 'default', checker_type: 'testlib', checker: 'checker.cpp',
    cases: [{ input: '1.in', output: '1.ans' }], judge_extra_files: ['assets/dictionary.txt'] };
  const prior = { content: '# Statement', config, score: 100, files: [
    ...[...existing, 'config.yaml'].map(name => ({ name, scope, size: 8 })),
    { name: 'sample.txt', scope: 'public' as const, size: 3 },
  ] };
  const init = { title: 'Revised', files: [{ scope, name: '1.in', content: bytes('new input') }] };
  const revised = problemRevision({ ...init, judge: {
    renameFiles: [{ scope, name: '1.in', newName: 'old.in' }, { scope, name: 'checker.cpp', newName: 'compare.cpp' }],
    removeFiles: [{ scope: 'public', name: 'sample.txt' }],
  } }, prior);
  assert.deepEqual(revised.data.config, { ...config, checker: 'compare.cpp', cases: [{ input: 'old.in', output: '1.ans' }] });
  assert.deepEqual(revised.data.files.map(file => file.name), ['1.in', 'config.yaml']);
  assert.ok(revised.copies.some(file => file.original.name === '1.in' && file.current?.name === 'old.in'));
  assert.ok(revised.copies.some(file => file.original.name === 'sample.txt' && !file.current));
  assert.equal(prior.config.checker, 'checker.cpp');
  assert.throws(() => problemRevision({ ...init, judge: { removeFiles: [{ scope, name: 'checker.cpp' }] } }, prior), /不存在/);
  assert.throws(() => problemRevision({ ...init, judge: { removeFiles: [{ scope, name: 'config.yaml' }] } }, prior), /评测配置/);
});

test('multipart uses binary files and retains nested testdata names without accepting arbitrary parts', async () => {
  const schema = z.object({ requestId: z.string().uuid(), judge: JudgeAuthoringSchema });
  const payload = { requestId: randomUUID(), judge: { configYaml: 'type: default' } };
  const data = new FormData();
  data.append('payload', JSON.stringify(payload));
  data.append('testdata:input/01.in', new Blob([new Uint8Array([0, 1, 255])]), '01.in');
  const submit = () => parseProblemAuthoringRequest(new Request('http://localhost/api/problems/create', { method: 'POST', body: data }), schema);
  const result = await submit();
  assert.deepEqual(result.input, payload);
  assert.deepEqual(result.files, [{ scope: 'testdata', name: 'input/01.in', content: new Uint8Array([0, 1, 255]) }]);
  data.append('testdata:../private', new Blob(['bad']), 'safe-name.txt');
  await assert.rejects(submit(), /上传文件的名称或分类无效/);
});

test('testdata ZIP expands within the private scope and accepts the Hydro configuration inside it', async () => {
  const schema = z.object({ requestId: z.string().uuid() });
  const zip = new JSZip();
  zip.file('input/1.in', 'original input');
  zip.file('output/1.ans', 'expected answer');
  const yaml = 'type: default\ncases:\n  - input: input/1.in\n    output: output/1.ans\n';
  zip.file('config.yaml', yaml);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const data = new FormData();
  data.append('payload', JSON.stringify({ requestId: randomUUID() }));
  data.append('testdata:data.zip', new Blob([new Uint8Array(bytes)]), 'data.zip');
  data.append('public:attachments.zip', new Blob([new Uint8Array(bytes)]), 'attachments.zip');
  const parse = () => parseProblemAuthoringRequest(new Request('http://localhost/api/problems/1/authoring', { method: 'PATCH', body: data }), schema);
  const result = await parse();
  assert.equal(result.archiveConfig, yaml);
  assert.deepEqual(result.files.map(({ name, scope }) => [scope, name]), [
    ['testdata', 'input/1.in'], ['testdata', 'output/1.ans'], ['public', 'attachments.zip'],
  ]);
  data.append('testdata:input/1.in', new Blob(['duplicate']), '1.in');
  await assert.rejects(parse(), /上传文件重名/);
});
