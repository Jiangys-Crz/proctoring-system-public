import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Prisma, QaImageAsset } from '@prisma/client';
import { prisma } from '../src/lib/db';
import { GET as download } from '../src/app/api/qa-assets/[id]/route';
import { attachQaImages, expireQaImageDrafts, storeQaImageDraft } from '../src/lib/qa-image-assets';

const owner = { examId: 'exam-q', uploaderScope: 'candidate:qa', bucket: 'qa' };
const input = { buffer: Buffer.from('synthetic QA image'), contentType: 'image/webp' };
const idOf = (url: string) => new URL(url, 'http://localhost').pathname.split('/').at(-1)!;
const get = (url: string) => download(new Request(new URL(url, 'http://localhost')), { params: Promise.resolve({ id: idOf(url) }) });

test('QA draft image survives publication, rejects expired/foreign adoption, and queues physical cleanup atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proctor-qa-drafts-'));
  const rows = new Map<string, QaImageAsset>();
  const jobs: { objectPath: string; requestedById: string }[] = [];
  const original = { setting: prisma.systemSetting.findUnique, transaction: prisma.$transaction, create: prisma.qaImageAsset.create,
    patch: prisma.qaImageAsset.updateMany, query: prisma.qaImageAsset.findMany, find: prisma.qaImageAsset.findFirst, legacyFind: prisma.legacyQaImage.findFirst };
  const matching = (where: Prisma.QaImageAssetWhereInput): QaImageAsset[] => [...rows.values()].filter(row => {
    const { id, examId, deletedAt, attachedAt, availableAt, expiresAt, accessKeyHash, OR } = where;
    if (typeof id === 'string' && row.id !== id || typeof id === 'object' && Array.isArray(id?.in) && !id.in.includes(row.id)) return false;
    if (typeof examId === 'string' && row.examId !== examId || examId === null && row.examId || examId && typeof examId === 'object' && examId.not === null && !row.examId) return false;
    if (deletedAt === null && row.deletedAt || attachedAt === null && row.attachedAt || attachedAt && typeof attachedAt === 'object' && 'not' in attachedAt && attachedAt.not === null && !row.attachedAt) return false;
    if (availableAt && typeof availableAt === 'object' && 'not' in availableAt && availableAt.not === null && !row.availableAt) return false;
    if (expiresAt && typeof expiresAt === 'object' && 'gt' in expiresAt && expiresAt.gt instanceof Date && row.expiresAt <= expiresAt.gt) return false;
    if (expiresAt && typeof expiresAt === 'object' && 'lte' in expiresAt && expiresAt.lte instanceof Date && row.expiresAt > expiresAt.lte) return false;
    if (accessKeyHash && row.accessKeyHash !== accessKeyHash) return false;
    return !OR || OR.some(item => matching({ ...item, id: row.id }).length > 0);
  });
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'LOCAL', localUploadDir: root } })) as never;
  prisma.qaImageAsset.create = (async ({ data }: { data: QaImageAsset }) => {
    const row: QaImageAsset = { ...data, availableAt: null, attachedAt: null, deletedAt: null };
    rows.set(row.id, row);
    return row;
  }) as never;
  prisma.qaImageAsset.updateMany = (async ({ where, data }: { where: Prisma.QaImageAssetWhereInput; data: Partial<QaImageAsset> }) => {
    const found = matching(where);
    for (const row of found) Object.assign(row, data);
    return { count: found.length };
  }) as never;
  prisma.qaImageAsset.findMany = (async ({ where }: { where: Prisma.QaImageAssetWhereInput }) => matching(where)) as never;
  prisma.qaImageAsset.findFirst = (async ({ where }: { where: Prisma.QaImageAssetWhereInput }) => matching(where)[0] || null) as never;
  prisma.legacyQaImage.findFirst = (async () => ({ bytes: Buffer.from('legacy QA image'), byteSize: 15 })) as never;
  const tx = { qaImageAsset: prisma.qaImageAsset, fileDeletionJob: { upsert: async ({ create }: { create: typeof jobs[number] }) => { jobs.push(create); } } } as unknown as Prisma.TransactionClient;
  prisma.$transaction = ((run: (tx: Prisma.TransactionClient) => Promise<unknown>) => run(tx)) as never;
  try {
    const draft = await storeQaImageDraft(owner, input, async () => {});
    assert.match(draft, /^\/api\/qa-assets\/[a-f0-9-]{36}\?asset=[A-Za-z0-9_-]{43}$/);
    const registered = rows.get(idOf(draft))!;
    assert.equal(registered.attachedAt, null);
    assert.deepEqual(await readFile(join(root, registered.objectPath)), input.buffer);
    const preview = await get(draft);
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('cache-control')!, /no-store/);
    assert.equal(await preview.text(), input.buffer.toString());
    assert.equal((await get(draft.replace(/=(.)/, (_match, first: string) => `=${first === 'a' ? 'b' : 'a'}`))).status, 404);
    await assert.rejects(attachQaImages(tx, { ...owner, uploaderScope: 'candidate:other' }, `![image](${draft})`), /图片不可用/);
    await assert.rejects(attachQaImages(tx, { ...owner, examId: 'exam-other' }, `![image](${draft})`), /图片不可用/);
    await attachQaImages(tx, owner, `![image](https://local.example${draft})`);
    assert(registered.attachedAt);
    const publicAsset = await get(draft);
    assert.match(publicAsset.headers.get('cache-control')!, /max-age=300/);
    await publicAsset.arrayBuffer();

    const abandoned = await storeQaImageDraft(owner, input, async () => {});
    const old = rows.get(idOf(abandoned))!;
    old.expiresAt = new Date(Date.now() - 1000);
    assert.equal((await get(abandoned)).status, 404, 'a draft cannot be read between expiry and cleanup');
    assert.equal(await expireQaImageDrafts(), 1);
    assert.equal(await expireQaImageDrafts(), 0, 'tombstoned objects are scheduled once');
    assert.deepEqual(jobs.map(row => row.objectPath), [old.objectPath]);
    await assert.rejects(attachQaImages(tx, owner, `![late](${abandoned})`), /图片不可用/);
    assert.equal(registered.deletedAt, null);

    await assert.rejects(storeQaImageDraft(owner, input, async () => { throw new Error('session rotated'); }), /session rotated/);
    assert.equal(await expireQaImageDrafts(new Date(Date.now() + 1000)), 1);
    registered.examId = null;
    assert.equal(await expireQaImageDrafts(new Date(Date.now() + 1000)), 1, 'exam deletion retains the destination until cleanup is queued');
    assert.equal((await get(draft)).status, 404);
    const legacy = await get(`/api/qa-assets/${idOf(draft)}?key=${'l'.repeat(43)}`);
    assert.equal(legacy.status, 200);
    assert.equal(await legacy.text(), 'legacy QA image');
  } finally {
    prisma.systemSetting.findUnique = original.setting; prisma.$transaction = original.transaction;
    prisma.qaImageAsset.create = original.create; prisma.qaImageAsset.updateMany = original.patch; prisma.qaImageAsset.findMany = original.query;
    prisma.qaImageAsset.findFirst = original.find; prisma.legacyQaImage.findFirst = original.legacyFind;
    await rm(root, { recursive: true, force: true });
  }
});
