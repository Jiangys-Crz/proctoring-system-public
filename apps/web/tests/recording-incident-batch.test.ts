import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceChannel, type EvidenceAlert, type EvidenceInterval } from '../src/lib/evidence-window';
import { incidentAlertsForSegments } from '../src/lib/recording-policy';

const date = (ms: number) => new Date(Date.UTC(2026, 11, 1) + ms);

function segment(id: string, sessionId: string | null, channel: string, start: number, end: number | null): EvidenceInterval {
  return { id, sessionId, channel, startedAt: date(start), endedAt: end === null ? null : date(end) };
}

type Row = EvidenceAlert & { evidenceDeletedAt: Date | null };
function alert(id: string, sessionId: string, time: number, type = 'SCREEN_SWITCH', message = ''): Row {
  return { id, sessionId, createdAt: date(time), type, message, evidenceDeletedAt: null };
}

function reader(rows: Row[]) {
  type Range = { sessionId: string; createdAt: { gt: Date; lt: Date } };
  const calls: Range[][] = [];
  const returned: string[] = [];
  const db = { alert: { async findMany({ where }: { where: { evidenceDeletedAt: null; OR: Range[] } }) {
    assert.equal(where.evidenceDeletedAt, null);
    calls.push(where.OR);
    const result = rows.filter(row => !row.evidenceDeletedAt && where.OR.some(range => range.sessionId === row.sessionId
      && row.createdAt > range.createdAt.gt && row.createdAt < range.createdAt.lt));
    returned.push(...result.map(row => row.id));
    return result;
  } } } as unknown as Parameters<typeof incidentAlertsForSegments>[0];
  return { db, calls, returned };
}

test('batched incident reads retain channel, session and strict 10 second boundaries in both modes', async () => {
  const segments = [
    segment('camera', 'a', 'DESKTOP_CAMERA', 2000, 3000),
    segment('nested', 'a', 'DESKTOP_SCREEN', 5000, 10_000),
    segment('long', 'a', 'DESKTOP_SCREEN', 0, 80_000),
    segment('mobile', 'a', 'MOBILE_CAMERA', 10_000, 40_000),
    segment('separate', 'a', 'DESKTOP_SCREEN', 400_000, 420_000),
    segment('other-session', 'b', 'DESKTOP_SCREEN', 700_000, 710_000),
    segment('orphan', null, 'DESKTOP_SCREEN', 0, 80_000),
    segment('unfinished', 'a', 'DESKTOP_SCREEN', 5000, null),
  ];
  const rows = [
    alert('exact-start', 'a', -10_000), alert('inside', 'a', -9_999), alert('screen', 'a', 9000),
    alert('camera-alert', 'a', 2500, 'CAMERA_CAPTURE_LOST'), alert('mobile_alert_test', 'a', 12_000),
    alert('legacy-mobile', 'a', 12_500, 'SCREEN_SWITCH', '离开第二机位页面'),
    alert('offline', 'a', 13_000, 'SECOND_CAMERA_OFFLINE'), alert('after-nested', 'a', 89_999),
    alert('exact-end', 'a', 90_000), alert('separate-alert', 'a', 420_000),
    alert('other', 'b', 705_000), alert('wrong-session', 'b', 9000), alert('in-gap', 'a', 200_000),
    { ...alert('deleted', 'a', 9000), evidenceDeletedAt: date(20_000) },
  ];

  for (const mode of ['all', 'first'] as const) {
    const { db, calls, returned } = reader(rows);
    const matches = await incidentAlertsForSegments(db, segments, mode);
    for (const clip of segments) {
      const expected = rows.filter(row => !row.evidenceDeletedAt && clip.endedAt && clip.sessionId === row.sessionId
        && evidenceChannel(row.type, row) === clip.channel
        && +clip.startedAt - 10_000 < +row.createdAt && +row.createdAt < +clip.endedAt + 10_000).map(row => row.id);
      const actual = matches.get(clip.id) ?? [];
      if (mode === 'first' && expected.length) {
        assert.equal(actual.length, 1);
        assert.ok(expected.includes(actual[0]));
      } else assert.deepEqual(actual.sort(), expected.sort());
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 3);
    for (const id of ['exact-start', 'exact-end', 'wrong-session', 'in-gap', 'deleted']) assert.ok(!returned.includes(id), id);
  }
});

test('500 adjacent recordings share a single indexed time range', async () => {
  const segments = Array.from({ length: 500 }, (_, i) => segment(String(i), 'session', 'DESKTOP_SCREEN', i * 4000, (i + 1) * 4000));
  const { db, calls } = reader([alert('incident', 'session', 100_000)]);
  const matches = await incidentAlertsForSegments(db, segments, 'first');
  assert.deepEqual(calls.map(ranges => ranges.length), [1]);
  assert.deepEqual([...matches.keys()], ['22', '23', '24', '25', '26', '27']);
  assert.deepEqual(matches.get('25'), ['incident']);
});

test('disjoint ranges are bounded per query and incomplete input requires no database read', async () => {
  const { db, calls } = reader([]);
  await incidentAlertsForSegments(db, [segment('pending', 'session', 'MOBILE_CAMERA', 0, null)], 'first');
  assert.equal(calls.length, 0);
  const segments = Array.from({ length: 215 }, (_, i) => segment(String(i), 'session', 'MOBILE_CAMERA', i * 100_000, i * 100_000 + 2000));
  await incidentAlertsForSegments(db, segments, 'all');
  assert.deepEqual(calls.map(ranges => ranges.length), [100, 100, 15]);
});
