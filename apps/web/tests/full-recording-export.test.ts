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
import { fullRecordingTrackId, type fullRecordingTracks } from '../src/lib/full-recording-archive';
import * as storedZip from '../src/lib/stored-zip';
import * as attachment from '../src/lib/attachment-admission';
import * as admission from '../src/lib/request-admission';

const routeCode = ts.transpileModule(readFileSync(new URL('../src/app/api/recordings/full/route.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
type Track = Awaited<ReturnType<typeof fullRecordingTracks>>[number];

function routeFixture(tracks: Track[]) {
  class AuthError extends Error { constructor(message: string, public status: number) { super(message); } }
  const proctorRooms = { some: { room: { examId: 'exam', proctors: { some: { userId: 'viewer' } } } } };
  let lists = 0;
  const stubs: Record<string, unknown> = {
    '@/lib/auth': { AuthError, requireUser: async (request: Request) => {
      if (!request.headers.has('test-signed-in')) throw new AuthError('login required', 401);
      return { id: 'viewer' };
    } },
    '@/lib/permissions': { getExamAccess: async (_user: unknown, examId: string) => ({ accessible: examId === 'exam', manageable: false }),
      candidateRoomScope: () => ({ rooms: proctorRooms }), monitorRoomScope: () => ({ examId: 'exam' }) },
    '@/lib/http': { ok: (data: unknown, init?: ResponseInit) => Response.json({ data }, init), fail: (message: string, status: number) => Response.json({ message }, { status }) },
    '@/lib/full-recording-archive': { fullRecordingTracks: async (examId: string, where: { examId: string; id?: string; rooms: unknown; AND?: unknown[] }) => {
      lists++;
      assert.equal(examId, 'exam'); assert.equal(where.examId, 'exam'); assert.deepEqual(where.rooms, proctorRooms);
      if (where.AND) assert.deepEqual(where.AND, [{ rooms: { some: { roomId: 'room', room: { examId: 'exam' } } } }]);
      return tracks.filter(track => !where.id || track.candidateId === where.id);
    } },
    '@/lib/full-recordings': fullRecordings, '@/lib/stored-zip': storedZip, '@/lib/attachment-admission': attachment, '@/lib/request-admission': admission,
  };
  const exports: { GET?: (request: Request) => Promise<Response> } = {};
  new Function('require', 'exports', routeCode)((name: string) => { assert.ok(name in stubs, name); return stubs[name]; }, exports);
  function get(query: string, headers: HeadersInit = { 'test-signed-in': '1' }, method = 'GET') {
    return exports.GET!(new Request('http://localhost/api/recordings/full?examId=exam&' + query, { headers, method }));
  }
  return { get, lists: () => lists, proctorRooms };
}

test('only completed full tracks are downloadable, with scoped Range MP4 and one original file per track in ZIP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'proctor-full-recording-test.'));
  const original = { sessions: prisma.clientSession.findMany, archive: prisma.fullRecordingArchive.findFirst, settings: prisma.systemSetting.findUnique, sources: prisma.mediaSegment.findMany, file: prisma.mediaSegment.findFirst };
  const began = new Date(), ended = new Date(+began + 30_000);
  const tracks: Track[] = ['DESKTOP_SCREEN', 'MOBILE_CAMERA'].map(channel => {
    const id = fullRecordingTrackId('exam', 'candidate', channel, { memberStudentId: 'one' });
    return { id, examId: 'exam', candidateId: 'candidate', memberName: '成员', channel, ready: true, windowStart: began, windowEnd: ended,
      examNumber: '001', candidateName: '../考生', byteSize: 5, objectPath: 'exam/candidate/' + id + '.mp4', expiresAt: new Date(+ended + 86_400_000) };
  });
  const { get, lists, proctorRooms } = routeFixture(tracks);
  const legacy = 'stream_' + '0'.repeat(64);
  let previews = 0;
  prisma.fullRecordingArchive.findFirst = (async ({ where }: { where: any }) => {
    assert.equal(where.examId, 'exam');
    assert.deepEqual(where.candidate.rooms, proctorRooms); assert.equal(where.exam.recordingsDeletedAt, null);
    assert.ok(where.expiresAt.gt instanceof Date);
    return tracks.find(track => track.id === where.id && track.candidateId === where.candidate.id && track.objectPath) || null;
  }) as never;
  prisma.systemSetting.findUnique = (async () => ({ value: { provider: 'LOCAL', localUploadDir: root } })) as never;
  const sessions = ['one', 'two', 'one'].map((memberStudentId, index) => ({ id: 'session-' + index, memberStudentId }));
  prisma.clientSession.findMany = (async ({ where }: { where: any }) => {
    assert.deepEqual(where.candidate.rooms, proctorRooms);
    assert.equal(where.candidateId, 'candidate');
    return sessions;
  }) as never;
  prisma.mediaSegment.findMany = (async ({ where }: { where: any }) => {
    previews++;
    assert.deepEqual(where.candidate, { examId: 'exam', id: 'candidate', rooms: proctorRooms });
    assert.equal(where.candidateId, 'candidate'); assert.equal(where.channel, tracks[0].channel);
    assert.ok(where.liveRecordingExpiresAt.gt instanceof Date); assert.equal(where.deletedAt, null); assert.equal(where.fullRecording, true);
    assert.deepEqual(where.OR, [{ sessionId: { in: ['session-0', 'session-2'] } }]);
    return [0, 2].map(index => ({ id: 'segment-' + index, startedAt: began, endedAt: ended }));
  }) as never;
  prisma.mediaSegment.findFirst = (async ({ where }: { where: any }) => {
    assert.deepEqual(where.candidate, { examId: 'exam', id: 'candidate', rooms: proctorRooms });
    assert.deepEqual(where.OR, [{ fullRecording: true }, { fullArchivedAt: { not: null } }]);
    return where.id.equals === legacy ? { examId: 'exam', candidateId: 'candidate', objectPath: 'exam/candidate/' + legacy + '.mp4', byteSize: 5 } : null;
  }) as never;
  try {
    await mkdir(path.join(root, 'exam/candidate'), { recursive: true });
    for (const track of tracks) await writeFile(path.join(root, track.objectPath!), 'media');
    await writeFile(path.join(root, 'exam/candidate/' + legacy + '.mp4'), 'older');
    const scope = 'candidateId=candidate';
    const first = scope + '&trackId=' + tracks[0].id;
    assert.equal((await get(scope, {})).status, 401);
    assert.equal(lists(), 0);
    assert.equal((await get('candidateId=outside&trackId=' + tracks[0].id)).status, 404);
    const catalog = (await (await get(scope)).json()).data;
    assert.equal(catalog.length, 2);
    assert.ok(catalog.every((track: Track) => track.ready));
    assert.ok(!JSON.stringify(catalog).includes('exam/candidate/'));
    assert.equal(previews, 0);
    const priorLists = lists();
    const range = await get(first, { 'test-signed-in': '1', range: 'bytes=1-3' });
    assert.equal(range.status, 206); assert.equal(range.headers.get('content-range'), 'bytes 1-3/5'); assert.equal(await range.text(), 'edi');
    assert.equal((await get(first, { 'test-signed-in': '1', range: 'bytes=6-' })).status, 416);
    assert.equal((await get(first, { 'test-signed-in': '1' }, 'HEAD')).headers.get('content-length'), '5');
    assert.equal(lists(), priorLists, 'seeking an archive never groups temporary recordings');
    const single = await get(first + '&download=1');
    assert.equal(single.headers.get('content-type'), 'video/mp4'); assert.match(single.headers.get('content-disposition')!, /attachment.*\.mp4/); assert.equal(await single.text(), 'media');
    const legacyRead = await get(scope + '&segmentId=' + legacy);
    assert.equal(legacyRead.status, 200); assert.equal(await legacyRead.text(), 'older');
    assert.equal((await get(scope + '&segmentId=not-found')).status, 404);
    tracks[0].ready = false;
    assert.equal(await (await get(first)).text(), 'media', 'late footage keeps the previous archive playable');
    assert.ok((await (await get(scope)).json()).data.find((row: Track) => row.id === tracks[0].id).videoUrl);
    assert.equal((await get(first + '&download=1')).status, 409);
    assert.equal((await get(scope + '&download=check')).status, 409);
    assert.equal((await get('roomId=room&download=1')).status, 409);
    const preview = (await (await get(first + '&preview=1')).json()).data;
    assert.deepEqual(preview.segments.map((row: { id: string }) => row.id), ['segment-0', 'segment-2']);
    assert.equal(previews, 1);
    tracks[0].ready = true;
    for (const selection of [scope, 'roomId=room']) {
      const response = await get(selection + '&download=1');
      assert.equal(response.headers.get('content-type'), 'application/zip');
      const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await response.arrayBuffer())));
      try {
        const entries = await reader.getEntries();
        assert.equal(entries.length, 2); assert.equal(new Set(entries.map(row => row.filename)).size, 2);
        for (const entry of entries) {
          assert.ok(!entry.directory); assert.match(entry.filename, /\.mp4$/); assert.ok(!entry.filename.split('/').includes('..'));
          assert.equal(await entry.getData(new TextWriter()), 'media');
        }
      } finally { await reader.close(); }
    }
    tracks.pop();
    assert.deepEqual((await (await get(scope + '&download=check')).json()).data, { format: 'mp4', trackCount: 1 });
    assert.equal(await (await get(scope + '&download=1')).text(), 'media');
    tracks[0].objectPath = 'exam/outside/' + tracks[0].id + '.mp4';
    assert.equal((await get(first)).status, 500);
  } finally {
    prisma.clientSession.findMany = original.sessions;
    prisma.fullRecordingArchive.findFirst = original.archive;
    prisma.systemSetting.findUnique = original.settings;
    prisma.mediaSegment.findMany = original.sources; prisma.mediaSegment.findFirst = original.file;
    await rm(root, { recursive: true, force: true });
  }
});
