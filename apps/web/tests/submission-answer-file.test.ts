import assert from 'node:assert/strict';
import { test } from 'node:test';
import JSZip from 'jszip';
import { z } from 'zod';
import { parseSubmissionBody, readSubmissionAnswerFile, validateSubmissionAnswerFormat } from '../src/lib/submission-answer-file';

const fields = ['lang'] as const;
const requestSchema = z.object({ lang: z.string().min(1), code: z.string() });
const multi = { subType: 'multi' };

test('binary answer uploads preserve the file and accept a real multi-answer archive', async () => {
  const zip = new JSZip();
  zip.file('answer1.out', '7\n');
  zip.file('answer2.out', '8\n');
  const archive = await zip.generateAsync({ type: 'uint8array' });
  const body = new FormData();
  body.set('lang', '_');
  body.set('file', new File([Uint8Array.from(archive)], 'answers.zip'));
  const { input, file } = await parseSubmissionBody(new Request('http://localhost', { method: 'POST', body }), requestSchema, fields);
  await assert.rejects(readSubmissionAnswerFile('default', input.code, file), /只有提交答案题/);
  const answer = await readSubmissionAnswerFile('submit_answer', input.code, file);
  assert.equal(answer?.name, 'answers.zip');
  assert.deepEqual(answer?.content, archive);
  assert.doesNotThrow(() => validateSubmissionAnswerFormat(multi, answer));
  assert.throws(() => validateSubmissionAnswerFormat(multi, {
    name: 'incomplete.zip', content: Uint8Array.from(archive.subarray(0, 30)),
  }), /须打包为 ZIP/);
  assert.throws(() => validateSubmissionAnswerFormat(multi, null), /须打包为 ZIP/);
});
