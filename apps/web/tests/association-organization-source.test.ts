import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAssociationLogo, readAssociationOrganizations } from '../src/lib/association-organization-source';

test('official directory includes only configured images while disambiguating against all colleges', async () => {
  const routes: Record<string, unknown[]> = {
    '/api/common/universities': [
      { universityId: 1, universityName: '甲大学', logoFileId: 42 },
      { universityId: 2, universityName: '乙大学', logoFileId: null },
    ],
    '/api/common/schools/1': [{ universityId: 1, schoolId: 3, schoolName: '工学院', logoFileId: null }],
    '/api/common/schools/2': [{ universityId: 2, schoolId: 4, schoolName: '工学院', logoFileId: 43 }],
  };
  const result = await readAssociationOrganizations(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, new URL(process.env.CWNUPAA_EXTERNAL_API_BASE || 'https://www.example.org/api').origin);
    assert.equal(init?.redirect, 'error');
    assert(routes[url.pathname]);
    return Response.json({ code: 200, data: routes[url.pathname] });
  });
  assert.deepEqual(result.map(item => [item.name, item.universityName, item.fileId, item.requiresContext]), [
    ['甲大学', '甲大学', 42, false], ['工学院', '乙大学', 43, true],
  ]);
});

test('a failed college request rejects the whole directory instead of interpreting it as removed colleges', async () => {
  await assert.rejects(readAssociationOrganizations(async input => Response.json(
    String(input).endsWith('/universities')
      ? { code: 200, data: [{ universityId: 1, universityName: '甲大学', logoFileId: null }] }
      : { code: 500, data: [] },
  )));
});

test('rejects arbitrary file locators, bad content types, and oversized responses', async () => {
  await assert.rejects(readAssociationLogo(NaN, () => { assert.fail('unexpected HTTP request'); }));
  await assert.rejects(readAssociationLogo(2, async () => new Response('bad', { headers: { 'Content-Type': 'text/html' } })), /格式/);
  await assert.rejects(readAssociationLogo(2, async () => new Response('', { headers: { 'Content-Length': '99999999' } })), /大小/);
});
