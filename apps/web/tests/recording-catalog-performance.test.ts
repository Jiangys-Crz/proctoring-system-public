import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/app/api/recordings/route.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function fixture(role = 'ADMIN') {
  const user = { id: 'current-user', role };
  const candidates = [
    { id: 'in-room', name: 'Room candidate', teamName: null, examNumber: '001', seatNo: '01' },
    { id: 'unassigned', name: 'Unassigned candidate', teamName: 'Team', examNumber: '002', seatNo: '' },
    { id: 'without-alerts', name: 'No incidents', teamName: null, examNumber: '003', seatNo: '02' }
  ];
  const exams = Array.from({ length: 40 }, (_, index) => ({
    id: `exam-${index}`, name: `Exam ${index}`, startAt: new Date(0),
    endAt: new Date(index === 3 ? Date.now() + 60_000 : 1),
    createdById: index === 0 || index === 3 ? user.id : 'another-admin',
    administrators: index === 1 ? [{ userId: user.id }] : [],
    candidates, rooms: [{ id: `room-${index}`, name: 'Room', candidates: [{ candidateId: 'in-room' }, { candidateId: 'without-alerts' }, { candidateId: 'out-of-scope' }] }]
  }));
  let queryCount = 0;
  let examQuery: any;
  const aggregateQueries: any[] = [];
  const db = {
    exam: { findMany: async (query: any) => { queryCount++; examQuery = query; return exams; } },
    alert: { groupBy: async () => { queryCount++; return [
      { candidateId: 'in-room', _count: { _all: 2 } }, { candidateId: 'unassigned', _count: { _all: 1 } }
    ]; } },
    mediaSegment: { groupBy: async (query: any) => { queryCount++; aggregateQueries.push(query); return [
      { examId: 'exam-1', fullRecording: false, _count: { _all: 7 }, _sum: { byteSize: 1234 } },
      { examId: 'exam-0', candidateId: 'without-alerts', fullRecording: true, _count: { _all: 5 }, _sum: { byteSize: 400 }, _min: { liveRecordingExpiresAt: new Date('2090-01-01T00:00:00Z') } },
    ]; } },
    fullRecordingArchive: { groupBy: async (query: any) => { queryCount++; aggregateQueries.push(query); return [
      { examId: 'exam-0', candidateId: 'without-alerts', _count: { _all: 1 }, _sum: { byteSize: 1024n }, _min: { expiresAt: new Date('2090-01-01T00:00:00Z') } },
      { examId: 'exam-2', candidateId: 'without-alerts', _count: { _all: 2 }, _sum: { byteSize: 8000n }, _min: { expiresAt: new Date('2090-01-01T00:00:00Z') } },
    ]; } },
    fileDeletionJob: { groupBy: async (query: any) => { queryCount++; aggregateQueries.push(query); return [{ examId: 'exam-1', _count: { _all: 3, lastError: 1 } }]; } }
  };
  class AuthError extends Error {}
  const mocks: Record<string, unknown> = {
    '@/lib/db': { prisma: db }, '@/lib/auth': { AuthError, requireUser: async () => user },
    '@/lib/permissions': { canManageExam: () => assert.fail('per-exam permission queries must not run'), canAccessCandidate: () => true,
      examAccessScope: () => ({}), monitorRoomScope: () => ({}), monitorCandidateScope: async () => {
        if (role === 'SUPER_ADMIN') return {};
        queryCount++;
        return { OR: [{ exam: { administrators: { some: { userId: user.id } } } }, { id: { in: ['in-room', 'without-alerts'] } }] };
      } },
    '@/lib/public-test': { publicTestExamId: async () => 'environment-test' },
    '@/lib/http': { ok: (data: unknown) => Response.json({ data }), fail: (message: string, status: number) => Response.json({ message }, { status }), toErrorMessage: String },
    '@/lib/recording-deletion': { RECORDING_CHANNELS: ['DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA', 'EVIDENCE_CLIP'] },
    '@/lib/desktop-releases': {}, '@/lib/upload-security': { UploadSecurityError: class extends Error {} },
    '@/lib/storage': {}, '@/lib/alert-evidence': {}
  };
  const exports: any = {};
  new Function('require', 'exports', code)((name: string) => {
    assert.ok(name in mocks, `Unexpected import ${name}`);
    return mocks[name];
  }, exports);
  return { get: exports.GET, queries: () => ({ count: queryCount, exams: examQuery, aggregates: aggregateQueries }) };
}

test('recording catalog keeps room scope, unassigned candidates and management permissions with a fixed query count', async () => {
  const f = fixture();
  const response = await f.get(new Request('http://localhost/api/recordings'));
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.length, 40);
  assert.deepEqual(data.slice(0, 4).map((exam: any) => exam.canDelete), [false, true, false, false]);
  assert.equal(data[1].mediaCount, 7);
  assert.equal(data[1].bytes, 1234);
  assert.equal(data[1].cleanupPending, 3);
  assert.equal(data[1].cleanupFailed, 1);
  assert.equal(data[2].cleanupPending, 0);
  assert.equal(data[0].recordingCount, 3);
  assert.equal(data[0].fullRecordingCount, 1, 'five working segments still produce one archived video');
  assert.equal(data[0].bytes, 1424);
  assert.equal(data[2].mediaCount, 0);
  assert.equal(data[2].rooms[0].fullRecordingCount, 2);
  assert.equal(data[2].hasFullRecordings, true, 'archived videos stay visible after the working segments are removed');
  assert.equal(data[0].fullRecordingNextExpiry, '2090-01-01T00:00:00.000Z');
  assert.deepEqual(data[0].rooms.map((room: any) => [room.id, room.candidates.map((candidate: any) => candidate.id)]), [
    ['room-0', ['in-room', 'without-alerts']], ['__unassigned', ['unassigned']]
  ]);
  const queries = f.queries();
  assert.equal(queries.count, 6, '40 exams require batched reads, not 40 additional management checks');
  assert.deepEqual(queries.exams.select.administrators.where, { userId: 'current-user' });
  const candidateScope = queries.exams.select.candidates.where;
  assert.deepEqual(candidateScope.OR[1], { id: { in: ['in-room', 'without-alerts'] } });
  assert.deepEqual(queries.exams.select.rooms.select.candidates.where.candidate, candidateScope);
  assert.deepEqual(queries.aggregates[0].where.candidate, candidateScope);
  assert.deepEqual(queries.aggregates[2].where.candidate, candidateScope);
  assert.deepEqual(queries.aggregates[1].where.examId, { in: ['exam-1'] });
  assert.deepEqual(queries.exams.select.rooms.select.candidates.select, { candidateId: true }, 'reuse candidate identities without loading them once per room');
  assert.equal(queries.exams.select.candidates.select.password, undefined);
});

test('super administrators may delete ended exams while active exams remain protected', async () => {
  const f = fixture('SUPER_ADMIN');
  const response = await f.get(new Request('http://localhost/api/recordings'));
  const { data } = await response.json();
  assert.deepEqual(data.slice(0, 4).map((exam: any) => exam.canDelete), [true, true, true, false]);
  assert.deepEqual(f.queries().exams.select.candidates.where, {});
  assert.equal(f.queries().count, 5);
});
