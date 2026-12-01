import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicDto, stripCredentialHashes } from '../src/lib/public-dto';
import { ok } from '../src/lib/http';

test('public DTO strips nested credentials and preserves dates without changing the original', () => {
  const date = new Date();
  const input = { monitoringAlertState: { private: 'state' }, createdAt: date, password: 'private', passwordHash: 'hash', apiKey: 'key', externalBoardApiKey: 'push-key', hydroBrowserApiKey: 'browser-key', hydroBrowserEventFeedApiKey: 'event-feed-key', nested: [{
    miniProgramTokenHash: 'mobile-hash', desktopTokenHash: 'desktop-hash', signingSecret: 'private', credentialTicket: 'ticket',
    user: { id: 'public-id', username: 'public-name', passwordHash: 'hash' },
  }] };
  const result = publicDto(input);
  assert.equal(result.createdAt, date);
  assert.deepEqual(Object.keys(result).sort(), ['createdAt', 'nested']);
  assert.deepEqual(result.nested, [{ user: { id: 'public-id', username: 'public-name' } }]);
  assert.equal(input.password, 'private'); assert.equal(input.nested[0].credentialTicket, 'ticket');
});

test('response safety net removes hashes while preserving explicitly authorized credential issuance/configuration', async () => {
  const issued = { desktopSessionToken: 'issued-desktop', miniProgramSessionToken: 'issued-mobile', pollToken: 'issued-poll', recoverySecret: 'issued-recovery',
    credentialTicket: 'issued-ticket', sharedSecret: 'authorized-settings', password: 'authorized-managed-candidate', externalBoardApiKey: 'must-never-leak', hydroBrowserApiKey: 'browser-key-must-never-leak', hydroBrowserEventFeedApiKey: 'event-feed-key-must-never-leak', nested: { passwordHash: 'hash', desktopTokenHash: 'hash', monitoringAlertState: { private: 'state' } } };
  const safe = stripCredentialHashes(issued);
  assert.deepEqual(safe.nested, {});
  const response = await ok(issued).json();
  assert.equal(response.data.desktopSessionToken, issued.desktopSessionToken);
  assert.equal(response.data.miniProgramSessionToken, issued.miniProgramSessionToken);
  assert.equal(response.data.recoverySecret, issued.recoverySecret);
  assert.equal(response.data.credentialTicket, issued.credentialTicket);
  assert.equal(response.data.sharedSecret, issued.sharedSecret);
  assert.equal(response.data.password, issued.password);
  assert.deepEqual(response.data.nested, {});
  assert.equal(response.data.externalBoardApiKey, undefined);
  assert.equal(response.data.hydroBrowserApiKey, undefined);
  assert.equal(response.data.hydroBrowserEventFeedApiKey, undefined);
});

test('redaction preserves JSON own keys and removes nested credentials in those branches', () => {
  const input = JSON.parse('{"__proto__":{"id":1,"passwordHash":"test"},"constructor":"literal"}');
  for (const clean of [stripCredentialHashes(input), publicDto(input)]) {
    assert.equal(Object.getPrototypeOf(clean), Object.prototype);
    assert.equal(Object.hasOwn(clean, '__proto__'), true);
    assert.deepEqual(JSON.parse(JSON.stringify(clean)), JSON.parse('{"__proto__":{"id":1},"constructor":"literal"}'));
  }
});
