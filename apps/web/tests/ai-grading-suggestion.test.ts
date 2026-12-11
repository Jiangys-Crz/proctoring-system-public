import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiGradingError, MAX_GRADING_INPUT_BYTES, suggestGrade } from '../src/lib/ai-grading-suggestion';

const settings = { baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model', apiKey: 'fixture' };
const material = { title: '求和', statement: '输出两数之和', maximum: 20, language: 'cpp', answer: 'cout << a+b;' };
const signal = new AbortController().signal;
const reply = (content: unknown, finish_reason = 'stop') => Response.json({ choices: [{ finish_reason, message: { content } }] });

test('AI grading sends only grading material, with optional authentication, and accepts zero or fractional scores', async t => {
  const withMetadata = { ...material, studentId: 'private-id', manualScore: 7 };
  let auth: string | null = null;
  let proposed = 0;
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init: RequestInit) => {
    assert.equal(url, settings.baseUrl + '/chat/completions');
    assert.equal(init.redirect, 'error');
    auth = new Headers(init.headers).get('authorization');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, settings.model);
    assert.deepEqual(body.messages.map((item: {role: string}) => item.role), ['system', 'user']);
    assert.deepEqual(JSON.parse(body.messages[1].content), material);
    return reply(JSON.stringify({ score: proposed, reason: '  正确处理了输入  ' }));
  });
  assert.deepEqual(await suggestGrade(settings, withMetadata, signal), { score: 0, reason: '正确处理了输入' });
  assert.equal(auth, 'Bearer fixture');
  proposed = 15.25;
  assert.equal((await suggestGrade({ ...settings, apiKey: '' }, material, signal)).score, proposed);
  assert.equal(auth, null);
});

test('malformed, truncated, oversized or out-of-range suggestions are rejected', async t => {
  let response: Response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const bad of ['plain text', '{"score":0}', '{"score":1,"reason":" "}', '{"score":21,"reason":"理由"}',
    '{"score":-1,"reason":"理由"}', '{"score":1.111,"reason":"理由"}','{"score":"1","reason":"理由"}',
    '{"score":1,"reason":"理由","save":true}']) {
    response = reply(bad);
    await assert.rejects(suggestGrade(settings, material, signal), { status: 502 });
  }
  const json = JSON.stringify({ score: 1, reason: '理由' });
  for (const language of ['json', '']) {
    response = reply(['```' + language, json, '```'].join('\n'));
    assert.deepEqual(await suggestGrade(settings, material, signal), { score: 1, reason: '理由' });
  }
  response = reply(['说明', '```json', json, '```'].join('\n'));
  await assert.rejects(suggestGrade(settings, material, signal), { status: 502 });
  response = reply(json, 'length');
  await assert.rejects(suggestGrade(settings, material, signal), { status: 502 });
  response = reply('x'.repeat(70_000));
  await assert.rejects(suggestGrade(settings, material, signal), { status: 502 });
  response = new Response('private upstream detail', { status: 403 });
  await assert.rejects(suggestGrade(settings, material, signal), error => error instanceof AiGradingError && error.status === 502 && !error.message.includes('private'));
});

test('unsupported inputs stop before dispatch, timeout and explicit cancellation remain distinguishable', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('fixture'); });
  await assert.rejects(suggestGrade(settings, { ...material, answer: ' '.repeat(20) }, signal), { status: 422 });
  await assert.rejects(suggestGrade(settings, { ...material, statement: '界'.repeat(MAX_GRADING_INPUT_BYTES / 2) }, signal), { status: 413 });
  assert.equal(fetch.mock.callCount(), 0);
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  await assert.rejects(suggestGrade(settings, material, signal), { status: 504 });
  await assert.rejects(suggestGrade(settings, material, AbortSignal.abort()), { status: 499 });
});
