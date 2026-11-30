import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedProblemLanguages, groupJudgeLanguages, languageFamily, resolveJudgeLanguage } from '../src/lib/exam-languages';
import { NATIVE_SUBMISSION_LANGUAGES, resolveJudgeLanguage as resolveExternalLanguage } from '@cwnupaa/proctor-shared';
import nativeProfiles from '../src/lib/native-judge-languages.json';

const ids = NATIVE_SUBMISSION_LANGUAGES.map(language => language.id);
const available = [
  ...NATIVE_SUBMISSION_LANGUAGES,
  ...['c.c11', 'cc.cc17o2', 'py.py3', 'java17', 'js.node', 'rs', '_'].map(id => ({ id, name: id })),
];
const programmingProblem = { problemType: 'default', languages: [] };

test('exactly the four current runtimes are advertised and installed', () => {
  assert.deepEqual(ids, ['cc.cc23', 'c.c23', 'py.pypy3', 'java.java21']);
  assert.deepEqual(Object.keys(nativeProfiles).sort(), [...ids].sort());
  assert.deepEqual(allowedProblemLanguages(programmingProblem, [], available), ids);
  assert.deepEqual(groupJudgeLanguages([...NATIVE_SUBMISSION_LANGUAGES]).map(group => group.name), ['C++', 'C', 'Python', 'Java']);
  assert.equal(languageFamily('ts'), 'typescript');
  assert.equal(resolveExternalLanguage('python', ['py.py3', 'py.pypy3']), 'py.py3');
});

test('legacy problem and exam restrictions retain their supported families without widening', () => {
  const problem = { ...programmingProblem, languages: ['cc.cc17o2', 'python3', 'java17', 'rs'] };
  assert.deepEqual(allowedProblemLanguages(problem, ['cpp', 'py3', 'go'], available), ['cc.cc23', 'py.pypy3']);
  assert.deepEqual(allowedProblemLanguages(programmingProblem, ['javascript'], available), []);
  assert.deepEqual(allowedProblemLanguages({ ...problem, languages: ['js.node'] }, [], available), []);
  assert.deepEqual(allowedProblemLanguages({ ...problem, problemType: 'objective' }, ['javascript'], available), ['_']);
  assert.deepEqual(allowedProblemLanguages({ ...problem, problemType: 'submit_answer' }, [], available), ['_']);
});

test('known aliases submit under the current runtime and cannot bypass restrictions', () => {
  for (const [alias, canonical] of [['cpp', 'cc.cc23'], ['cc.cc20o2', 'cc.cc23'], ['c.c11', 'c.c23'],
    ['python', 'py.pypy3'], ['py.py3', 'py.pypy3'], ['java17', 'java.java21']]) {
    assert.equal(resolveJudgeLanguage(alias, ids), canonical);
    assert.equal(resolveJudgeLanguage(alias, ids.filter(id => id !== canonical)), null);
  }
  for (const lang of ['js', 'rust', 'go', 'cpp404', '_']) assert.equal(resolveJudgeLanguage(lang, ids), null);
  assert.equal(resolveJudgeLanguage('_', ['_']), '_');
});
