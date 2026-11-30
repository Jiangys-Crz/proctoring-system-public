import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { GET, HEAD } from '../src/app/api/uploads/file/[...key]/route';
import { prisma } from '../src/lib/db';
import { objectHash } from '../src/lib/file-deletion';
import { signedLocalObjectUrl } from '../src/lib/storage';

test('a committed exam tombstone revokes old signed links while cleanup is pending', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'proctor-exam-media-revocation-'));
  const examId = 'removed-exam';
  const stale = `${examId}/candidate/live/old-frame.webp`;
  const shared = `${examId}/candidate/shared.webm`;
  const screenImage = `screen-control/${examId}/old.webp`;
  const qaImage = `qa/${examId}/staff/old.webp`;
  const sibling = `${examId}-other/candidate/active.webm`;
  const stream = `${examId}/candidate/stream_${'a'.repeat(64)}.mp4`;
  const original = {
    settings: prisma.systemSetting.findUnique,
    deletion: prisma.fileDeletionJob.findFirst,
    media: prisma.mediaSegment.findFirst,
    references: prisma.$queryRaw,
  };
  const storage = { provider: 'LOCAL', localUploadDir: root };
  let committed = false;
  let stillReferenced = true;
  let jobReads = 0;
  let activeSegments = 0;
  prisma.systemSetting.findUnique = (async () => ({ value: storage })) as unknown as typeof original.settings;
  prisma.fileDeletionJob.findFirst = (async ({ where }: { where: Prisma.FileDeletionJobWhereInput }) => {
    jobReads++;
    if (!committed || !where.OR?.some(entry => entry.kind === 'EXAM_SWEEP'
      && entry.examId === examId && entry.objectHash === objectHash(examId))) return null;
    return { kind: 'EXAM_SWEEP' };
  }) as unknown as typeof original.deletion;
  prisma.mediaSegment.findFirst = (async ({ where }: { where: Prisma.MediaSegmentWhereInput }) => {
    activeSegments++;
    assert.equal(where.objectPath, stream);
    return null;
  }) as unknown as typeof original.media;
  prisma.$queryRaw = (async (_parts: TemplateStringsArray, ...args: unknown[]) => {
    const forms = args.flatMap(item => item && typeof item === 'object' && 'values' in item ? item.values : []);
    return stillReferenced && forms.includes(shared) ? [{ matchedPath: shared }] : [];
  }) as unknown as typeof original.references;
  async function read(key: string, head = false) {
    const url = new URL(signedLocalObjectUrl(key), 'http://localhost');
    const context = { params: Promise.resolve({ key: key.split('/') }) };
    const response = await (head ? HEAD : GET)(new Request(url, head ? { method: 'HEAD' } : undefined), context);
    await response.body?.cancel();
    return response.status;
  }
  try {
    for (const key of [stale, shared, screenImage, qaImage, sibling, stream]) {
      await mkdir(path.dirname(path.join(root, key)), { recursive: true });
      await writeFile(path.join(root, key), 'fixture');
    }
    assert.equal(await read(stale), 200, 'the browser link works before deletion');
    committed = true;
    assert.equal(await read(stale), 404);
    assert.equal(await read(screenImage, true), 404);
    assert.equal(await read(qaImage), 404);
    assert.equal(await read(shared), 200, 'another record holds the same key');
    assert.equal(await read(sibling), 200, 'similar exam IDs are not the same namespace');
    stillReferenced = false;
    assert.equal(await read(shared), 404, 'checks do not cache a previous shared reference');
    const legacyReads = jobReads;
    assert.equal(await read(stream), 404);
    assert.equal(jobReads, legacyReads, 'archived stream clips use their existing metadata check');
    assert.equal(activeSegments, 1);
  } finally {
    prisma.systemSetting.findUnique = original.settings;
    prisma.fileDeletionJob.findFirst = original.deletion;
    prisma.mediaSegment.findFirst = original.media;
    prisma.$queryRaw = original.references;
    await rm(root, { recursive: true, force: true });
  }
});
