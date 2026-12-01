import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { ZipReader, Uint8ArrayReader, TextWriter } from '@zip.js/zip.js';
import { prisma } from '../src/lib/db';
import * as fullRecordings from '../src/lib/full-recordings';
import * as storedZip from '../src/lib/stored-zip';
import * as attachment from '../src/lib/attachment-admission';
import * as admission from '../src/lib/request-admission';
import * as storage from '../src/lib/storage';

const routeCode = ts.transpileModule(readFileSync(new URL('../src/app/api/recordings/full/route.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function routeFixture() {
  class AuthError extends Error { constructor(message: string, public status: number) { super(message); } }
  const stubs: Record<string, unknown> = {
    '@/lib/auth': { AuthError, requireUser: async (request: Request) => {
      if (!request.headers.has('test-signed-in')) throw new AuthError('login required', 401);
      return { id: 'viewer' };
    } },
    '@/lib/permissions': { getExamAccess: async (_user: unknown, examId: string) => ({ accessible: examId === 'exam', manageable: false }),
      candidateRoomScope: () => ({ examId: 'exam', rooms: { some: { room: { examId: 'exam', proctors: { some: { userId: 'viewer' } } } } } }) },
    '@/lib/http': { ok: (data: unknown, init?: ResponseInit) => Response.json({ data }, init), fail: (message: string, status: number) => Response.json({ message }, { status }) },
    '@/lib/full-recordings': fullRecordings, '@/lib/stored-zip': storedZip, '@/lib/attachment-admission': attachment, '@/lib/request-admission': admission,
    '@/lib/storage': storage,
  };
  const exports: { GET?: (request: Request) => Promise<Response> } = {};
  new Function('require', 'exports', routeCode)((name: string) => { assert.ok(name in stubs, name); return stubs[name]; }, exports);
  return (query: string, signedIn = true) => exports.GET!(new Request(`http://localhost/api/recordings/full?${query}`, { headers: signedIn ? { 'test-signed-in': '1' } : {} }));
}

test('full recording archive stays authenticated and scoped, stores original bytes and lists offline gaps', async () => {
  const get = routeFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), 'proctor-full-recording-test.'));
  const before = { settings: prisma.systemSetting.findUnique, records: prisma.mediaSegment.findMany, file: prisma.mediaSegment.findFirst, count: prisma.mediaSegment.count };
  const savedSessionSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'full-recording-synthetic-test-secret';
  const beganAt = new Date('2026-11-30T01:00:00Z');
  const date = (seconds: number) => new Date(+beganAt + seconds * 1000);
  const expires = new Date(Date.now() + 60_000);
  const rows = [0, 2].map((offset, index) => ({
    id: `stream_${String(index).repeat(64)}`, examId: 'exam', candidateId: 'candidate', sessionId: 'session', channel: 'DESKTOP_SCREEN',
    objectPath: `exam/candidate/stream_${String(index).repeat(64)}.mp4`, byteSize: 5,
    startedAt: date(offset), endedAt: date(offset + 1), liveRecordingExpiresAt: expires,
    candidate: { examNumber: '001', name: '../考生', teamName: null }, session: { startedAt: beganAt, endedAt: date(3), memberName: null },
  }));
  let reads = 0;
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'LOCAL', localUploadDir: root } })) as never;
  const allowedRows = ({ where }: { where: Record<string, unknown> }) => {
    reads++;
    assert.equal(where.examId, 'exam');
    assert.equal(where.fullRecording, true);
    assert.equal(where.deletedAt, null);
    assert.ok((where.liveRecordingExpiresAt as { gt: Date }).gt instanceof Date);
    assert.deepEqual(where.candidate, { examId: 'exam', id: 'candidate',
      rooms: { some: { room: { examId: 'exam', proctors: { some: { userId: 'viewer' } } } } } });
    const id = where.id as { startsWith: string; equals?: string };
    assert.equal(id.startsWith, 'stream_');
    return rows.filter(row => row.id.startsWith(id.startsWith) && (!id.equals || row.id === id.equals));
  };
  prisma.mediaSegment.findMany = (async (query: Parameters<typeof allowedRows>[0]) => allowedRows(query)) as never;
  prisma.mediaSegment.findFirst = (async (query: Parameters<typeof allowedRows>[0] & { select: unknown }) => {
    assert.deepEqual(query.select, { objectPath: true });
    return allowedRows(query)[0] ?? null;
  }) as never;
  prisma.mediaSegment.count = (async (query: Parameters<typeof allowedRows>[0]) => allowedRows(query).length) as never;
  try {
    assert.equal((await get('examId=exam&download=1', false)).status, 401);
    assert.equal((await get('examId=other&download=1')).status, 403);
    assert.equal(reads, 0);
    await mkdir(path.join(root, 'exam/candidate'), { recursive: true });
    for (const row of rows) await writeFile(path.join(root, row.objectPath), 'video');
    const playback = await get('examId=exam&candidateId=candidate');
    assert.equal(playback.status, 200);
    const { data: tracks } = await playback.json();
    const segmentLink = `/api/recordings/full?examId=exam&candidateId=candidate&segmentId=${rows[0].id}`;
    assert.equal(tracks[0].segments[0].objectPath, segmentLink);
    const redirect = await get(`examId=exam&candidateId=candidate&segmentId=${rows[0].id}`);
    assert.equal(redirect.status, 302);
    assert.match(redirect.headers.get('location') || '', /^\/api\/uploads\/file\/exam\/candidate\/stream_0+\.mp4\?exp=/);
    assert.equal((await get('examId=exam&candidateId=candidate&segmentId=not-found')).status, 404);
    assert.deepEqual(await (await get('examId=exam&candidateId=candidate&download=check')).json(), { data: { segmentCount: 2 } });
    const response = await get('examId=exam&candidateId=candidate&download=1');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition') || '', /attachment.*recordings-.*\.zip/);
    const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await response.arrayBuffer())));
    try {
      const entries = await reader.getEntries();
      assert.equal(entries.length, 3);
      assert.equal(entries[0].filename, '录像时间线.json');
      assert.ok(!entries[0].directory);
      const manifest = JSON.parse(await entries[0].getData(new TextWriter()));
      assert.deepEqual(manifest[0].timeline[1], { file: null, start: date(1).toISOString(), end: date(2).toISOString(), note: '无录制画面' });
      for (const entry of entries.slice(1)) {
        assert.equal(entry.filename.split('/').includes('..'), false);
        assert.ok(!entry.directory);
        assert.equal(await entry.getData(new TextWriter()), 'video');
      }
    } finally { await reader.close(); }
  } finally {
    prisma.systemSetting.findUnique = before.settings;
    prisma.mediaSegment.findMany = before.records; prisma.mediaSegment.findFirst = before.file;
    prisma.mediaSegment.count = before.count;
    if (savedSessionSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = savedSessionSecret;
    await rm(root, { recursive: true, force: true });
  }
});
