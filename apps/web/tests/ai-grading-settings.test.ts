import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { AiGradingSettingsInput, getAiGradingSettings, getAiGradingSettingsView, saveAiGradingSettings } from '../src/lib/ai-grading-settings';
import { prisma } from '../src/lib/db';
import { generateLiveApiKey, liveApiKeyHash } from '../src/lib/live-api-key';
import { revealLiveApiKey } from '../src/lib/live-api-secret';
import { openSettingSecret } from '../src/lib/setting-secret';

test('AI config normalizes the compatible API base and rejects invalid credentials and addresses', () => {
  const parse = (baseUrl: string) => AiGradingSettingsInput.safeParse({ baseUrl, model: 'provider/model' });
  assert.deepEqual(parse('https://models.example/v1/').data, { baseUrl: 'https://models.example/v1', model: 'provider/model' });
  for (const url of ['http://127.0.0.1:8081/v1', 'http://192.168.17.12:8000/v1', 'http://[fd00::1]/v1']) assert.ok(parse(url).success);
  for (const url of ['file:///tmp/model', 'http://external.example', 'http://10.spoof.example', 'https://user:pass@model.example/v1',
    'https://external.example/v1?key=sensitive', 'https://external.example/v1/chat/completions/']) assert.equal(parse(url).success, false);
  assert.equal(AiGradingSettingsInput.safeParse({ baseUrl: 'https://models.example', model: 'model', apiKey: 'token\r\nHeader' }).success, false);
});

test('AI config redacts keys, preserves or revokes them atomically and only allows keyless local inference', async t => {
  const oldSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'unit-test-only-session-secret-for-the-settings';
  t.after(() => {
    if (oldSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = oldSecret;
  });
  let stored: { baseUrl: string; model: string; keyCiphertext: string | null } | null = null;
  const table = {
    findUnique: async () => stored && { value: stored },
    upsert: async (args: { update: { value: NonNullable<typeof stored> } }) => { stored = args.update.value; },
  };
  const originalFind = prisma.systemSetting.findUnique, originalTransaction = prisma.$transaction;
  prisma.systemSetting.findUnique = table.findUnique as never;
  prisma.$transaction = ((work: (db: { systemSetting: typeof table }) => Promise<unknown>) => work({ systemSetting: table })) as never;
  t.after(() => {
    prisma.systemSetting.findUnique = originalFind;
    prisma.$transaction = originalTransaction;
  });

  const endpoint = { baseUrl: 'https://models.example/v1', model: 'unit-test-model' };
  const apiKey = 'unit-test-api-key-0123';
  assert.equal(await getAiGradingSettings(), null);
  assert.deepEqual(await saveAiGradingSettings({ ...endpoint, apiKey }), { ...endpoint, hasApiKey: true });
  assert.equal(JSON.stringify(stored).includes(apiKey), false);
  assert.equal(JSON.stringify(await getAiGradingSettingsView()).includes(apiKey), false);
  assert.deepEqual(await getAiGradingSettings(), { ...endpoint, apiKey });
  const updated = { ...endpoint, model: 'updated-model' };
  await saveAiGradingSettings(updated);
  assert.deepEqual(await getAiGradingSettings(), { ...updated, apiKey });
  await assert.rejects(saveAiGradingSettings({ ...updated, baseUrl: 'https://different.example/v1' }), /更换接口地址/);
  const ciphertext = (await table.findUnique())!.value.keyCiphertext!;
  assert.throws(() => openSettingSecret('live-api-key', ciphertext));
  assert.deepEqual(await saveAiGradingSettings({ removeApiKey: true }), { ...updated, hasApiKey: false });
  assert.equal(await getAiGradingSettings(), null);
  const local = { ...updated, baseUrl: 'http://127.0.0.1:8899/v1' };
  await saveAiGradingSettings(local);
  assert.deepEqual(await getAiGradingSettings(), { ...local, apiKey: '' });

  // Verify that extracting the existing shared cipher keeps legacy live keys readable.
  const live = generateLiveApiKey();
  const iv = randomBytes(12);
  const secret = createHash('sha256').update('live-api-key:v1:' + process.env.SESSION_SECRET).digest();
  const legacy = createCipheriv('aes-256-gcm', secret, iv);
  const data = Buffer.concat([legacy.update(live, 'utf8'), legacy.final()]);
  const fixture = [iv, legacy.getAuthTag(), data].map(part => part.toString('base64url')).join('.');
  assert.equal(revealLiveApiKey(fixture, liveApiKeyHash(live)), live);
});
