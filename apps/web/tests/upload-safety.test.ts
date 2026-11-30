import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { prisma } from '../src/lib/db';
import { createClientSessionToken } from '../src/lib/client-auth';
import { POST } from '../src/app/api/client/upload/route';
import { POST as legacyPOST } from '../src/app/api/uploads/route';

test('retired surveillance uploads never read a body or create media, and still reject invalid credentials', async () => {
  const originals = { session: prisma.clientSession.findFirst, setting: prisma.systemSetting.findUnique };
  const token = createClientSessionToken();
  prisma.clientSession.findFirst = (async ({ where }: { where?: Prisma.ClientSessionWhereInput }) => where?.OR?.some(item => item.desktopTokenHash === token.tokenHash)
    ? { examId: 'exam' } : null) as unknown as typeof originals.session;
  prisma.systemSetting.findUnique = (async () => null) as typeof originals.setting;
  let reads = 0;
  try {
    assert.equal(legacyPOST, POST);
    for (const [credential, status] of [[token.token, 200], ['invalid-token', 401], ['', 401]] as const) {
      const body = new ReadableStream({ pull(controller) { reads++; controller.error(new Error('unexpected intake')); } }, { highWaterMark: 0 });
      const request = new Request('http://localhost/api/client/upload', { method: 'POST',
        headers: { 'x-proctor-session-token': credential }, body, duplex: 'half' } as RequestInit);
      const response = await POST(request);
      assert.equal(response.status, status);
      if (status === 200) assert.deepEqual((await response.json()).data, { discarded: true, reason: 'server_recording' });
      assert.equal(request.bodyUsed, false);
      await request.body?.cancel();
    }
    assert.equal(reads, 0);
  } finally {
    prisma.clientSession.findFirst = originals.session;
    prisma.systemSetting.findUnique = originals.setting;
  }
});
