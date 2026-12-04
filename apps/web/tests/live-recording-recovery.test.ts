import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ingestLiveRecordings, LIVE_RECORDING_RETENTION_MS, liveSegmentTime, recoverLiveRecordingMarkers, scanLiveRecordingSpool } from '../src/lib/live-recordings';

const now = new Date('2026-12-04T10:00:00Z');
const yesterday = new Date(+now - 25 * 3600_000);
const offline = async () => ({ ready: false });
const online = async () => ({ ready: true });
const video = new URL('./fixtures/material-room.mp4', import.meta.url);

async function spool(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'live-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'live', 'session_DESKTOP_SCREEN', '100');
  await mkdir(dir, { recursive: true });
  async function file(second: number, mtime: Date) {
    const filename = path.join(dir, `2026-12-03_08-59-${String(second).padStart(2, '0')}-000000.mp4`);
    await copyFile(video, filename);
    await utimes(filename, mtime, mtime);
    return filename;
  }
  return { root, file };
}

test('completed segments accept long positive native durations and reject invalid times', () => {
  const name = '2026-12-04_08-59-00-001234.mp4';
  const timing = liveSegmentTime(name, '601.25\n');
  assert.equal(timing?.endedAt.toISOString(), '2026-12-04T09:09:01.251Z');
  for (const value of ['0', '-1', '1e99', '9'.repeat(20), 'NaN']) assert.equal(liveSegmentTime(name, value), null);
});

test('recover a decodable closed MP4 after a lost completion callback; leave active, fresh and corrupt sources alone', async t => {
  const { root, file } = await spool(t);
  const stale = await file(1, yesterday);
  const fresh = await file(2, now);
  const corrupt = await file(3, yesterday);
  await writeFile(corrupt, 'not an MP4'); await utimes(corrupt, yesterday, yesterday);
  await recoverLiveRecordingMarkers(root, now, '', async () => { throw Error('offline'); });
  await recoverLiveRecordingMarkers(root, now, '', online);
  await ingestLiveRecordings(root, now);
  await access(stale);
  await assert.rejects(access(stale + '.complete'), { code: 'ENOENT' });
  await recoverLiveRecordingMarkers(root, now, '', offline);
  assert.equal(Number(await readFile(stale + '.complete', 'utf8')), 3);
  assert.deepEqual(await readFile(stale), await readFile(video));
  for (const untouched of [fresh, corrupt]) {
    await access(untouched);
    await assert.rejects(access(untouched + '.complete'), { code: 'ENOENT' });
  }
});

test('bad native durations do not discard playable footage and repair passes advance past damaged files', async t => {
  const { root, file } = await spool(t);
  for (let i = 1; i <= 4; i++) {
    const corrupt = await file(i, yesterday);
    await writeFile(corrupt, 'broken'); await utimes(corrupt, yesterday, yesterday);
  }
  const valid = await file(5, yesterday);
  await writeFile(valid + '.complete', 'invalid-duration');
  await ingestLiveRecordings(root, now);
  const cursor = await recoverLiveRecordingMarkers(root, now, '', offline);
  await assert.rejects(access(valid + '.complete'), { code: 'ENOENT' });
  await recoverLiveRecordingMarkers(root, now, cursor, offline);
  assert.equal(Number(await readFile(valid + '.complete', 'utf8')), 3);
});

test('an unfinished file is only expired on a closed source after the retention period', async t => {
  const { root, file } = await spool(t);
  const expired = await file(1, new Date(+now - LIVE_RECORDING_RETENTION_MS - 1000));
  await recoverLiveRecordingMarkers(root, now, '', online);
  await access(expired);
  await recoverLiveRecordingMarkers(root, now, '', offline);
  await assert.rejects(access(expired), { code: 'ENOENT' });
});

test('a later publisher can recover the previous run while an unknown, old or future start leaves it untouched', async t => {
  const { root, file } = await spool(t);
  const stale = await file(4, yesterday);
  for (const since of ['bad-date', yesterday.toISOString(), new Date(+now + 1000).toISOString()]) {
    await recoverLiveRecordingMarkers(root, now, '', async () => ({ ready: true, since }));
    await assert.rejects(access(stale + '.complete'), { code: 'ENOENT' });
  }
  await recoverLiveRecordingMarkers(root, now, '', async (id, channel) => {
    assert.deepEqual([id, channel], ['session', 'DESKTOP_SCREEN']);
    return { ready: true, since: now.toISOString() };
  });
  assert.equal(Number(await readFile(stale + '.complete', 'utf8')), 3);
});

test('a late native completion wins if it arrives while recovery inspects the source', async t => {
  const { root, file } = await spool(t);
  const stale = await file(1, yesterday);
  await recoverLiveRecordingMarkers(root, now, '', async () => {
    await writeFile(stale + '.complete', '3.01234\n');
    return { ready: false };
  });
  assert.equal(await readFile(stale + '.complete', 'utf8'), '3.01234\n');
});

const nativeRun = '77'.repeat(16);
const otherRun = '88'.repeat(16);
const baseTime = +now - 3600_000;
function mp4Box(name: string, body: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length); header.write(name, 4);
  return Buffer.concat([header, body]);
}

async function nativeFixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-clock-spool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function add(ms: number, n: number, dtsNs: bigint, duration: number,
    mode = '100', source = 'candidate_DESKTOP_SCREEN', streamId = nativeRun) {
    const date = new Date(baseTime + ms);
    const name = date.toISOString().replace('T', '_').replace(/:/g, '-').replace(/\.(\d{3})Z$/, '-$1000.mp4');
    const dir = path.join(root, 'live', source, mode);
    await mkdir(dir, { recursive: true });
    const key = path.join(dir, name);
    const body = Buffer.alloc(44);
    Buffer.from(streamId, 'hex').copy(body, 4);
    body.writeBigUInt64BE(BigInt(n), 20); body.writeBigInt64BE(dtsNs, 28);
    body.writeBigInt64BE(BigInt(+date) * 1_000_000n, 36);
    await writeFile(key, mp4Box('moov', mp4Box('udta', mp4Box('mtxi', body))));
    await writeFile(key + '.complete', String(duration));
    return key;
  }
  return { root, add };
}

test('one recorder run uses its DTS clock through initial RTMP buffering, across recording modes and concurrent imports', async t => {
  const { root, add } = await nativeFixture(t);
  // Put seq 2 in the first enumerated mode. Directory order must not choose its jittered wall time as the anchor.
  await add(3995, 2, 6_000_000_000n, 3, '010');
  await add(0, 0, 0n, 3);
  await add(995, 1, 3_000_000_000n, 3);
  await add(6994, 3, 9_000_000_000n, 2.9);
  // Identical recorder ID on another logical source must have an independent reference.
  await add(11000, 0, 0n, 1, '100', 'other_DESKTOP_SCREEN');
  const scans = await Promise.all([scanLiveRecordingSpool(root, now), scanLiveRecordingSpool(root, now)]);
  for (const rows of scans) {
    const track = rows.filter(s => s.sessionId === 'candidate');
    assert.deepEqual(track.map(s => [+s.startedAt - baseTime, +s.endedAt - baseTime]),
      [[0, 3000], [3000, 6000], [6000, 9000], [9000, 11900]]);
    assert.equal(+rows.find(s => s.sessionId === 'other')!.startedAt, baseTime + 11000);
  }
});

test('durable clock survives source removal, applies negative offsets to late segments, leaves DTS gaps, and isolates a reconnect', async t => {
  const { root, add } = await nativeFixture(t);
  const large = 4_000_000_000_000_000_000n;
  const first = await add(3000, 1, large + 3_000_000_000n, 3);
  await scanLiveRecordingSpool(root, now);
  await rm(first); await rm(first + '.complete');
  await add(1800, 0, large, 3, '010');
  await add(7900, 3, large + 9_000_000_000n, 2.9);
  await add(15000, 0, 0n, 1, '100', 'candidate_DESKTOP_SCREEN', otherRun);
  const rows = await scanLiveRecordingSpool(root, now);
  assert.deepEqual(rows.map(s => [+s.startedAt - baseTime, +s.endedAt - baseTime]), [[0,3000], [9000,11900], [15000,16000]]);
});

test('clock errors preserve the native bytes and markers while legacy inputs still use filename timing', async t => {
  const { root, add } = await nativeFixture(t);
  const file = await add(0, 0, 0n, 1);
  const key = path.join(path.dirname(path.dirname(file)), '.clock-' + nativeRun);
  await writeFile(key, 'corrupt');
  const legacy = await add(10000, 1, 1n, 3);
  await copyFile(video, legacy);
  assert.deepEqual((await scanLiveRecordingSpool(root, now)).map(s => s.filename), [legacy]);
  await access(file); await access(file + '.complete');
  await rm(key);
  assert.equal((await scanLiveRecordingSpool(root, now)).length, 2);
});

test('clock anchors are removed only after retention on an offline, drained source', async t => {
  const { root, add } = await nativeFixture(t);
  const file = await add(0, 0, 0n, 1);
  await scanLiveRecordingSpool(root, now);
  const clock = path.join(path.dirname(path.dirname(file)), '.clock-' + nativeRun);
  const old = new Date(+now - LIVE_RECORDING_RETENTION_MS - 5000);
  await utimes(clock, old, old);
  await recoverLiveRecordingMarkers(root, now, '', offline);
  await access(clock);
  await rm(file); await rm(file + '.complete');
  await recoverLiveRecordingMarkers(root, now, '', online);
  await access(clock);
  await recoverLiveRecordingMarkers(root, now, '', async () => { throw Error('unavailable'); });
  await access(clock);
  await recoverLiveRecordingMarkers(root, now, '', offline);
  await assert.rejects(access(clock), { code: 'ENOENT' });
});

test('warm incident spool scans invalidate replaced markers and media, and still validate the durable anchor', async t => {
  const { root, add } = await nativeFixture(t);
  const cache = new Map();
  const file = await add(0, 0, 0n, 2, '010');
  const later = await add(500, 1, 3_000_000_000n, 3, '010');
  const scan = () => scanLiveRecordingSpool(root, now, cache);
  assert.equal((await scan()).length, 2);
  assert.equal(cache.size, 2);
  assert.equal(+(await scan())[1].startedAt, baseTime + 3000);

  await writeFile(later + '.new', '4'); await rename(later + '.new', later + '.complete');
  assert.equal(+(await scan())[1].endedAt, baseTime + 7000);
  const replacement = await add(600, 2, 7_000_000_000n, 3, '010');
  await rename(replacement, later);
  assert.equal(+(await scan())[1].startedAt, baseTime + 7000);
  const anchor = path.join(path.dirname(path.dirname(file)), '.clock-' + nativeRun);
  await writeFile(anchor, 'corrupt');
  assert.equal((await scan()).length, 0);
  await access(later); await access(later + '.complete');
});

test('an unreadable source does not block healthy imports or unfinished recording recovery', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { root, file } = await spool(t);
  const healthy = await file(1, yesterday);
  const bad = path.join(root, 'live', 'blocked_DESKTOP_SCREEN');
  await mkdir(path.join(bad, '100'), { recursive: true });
  await chmod(bad, 0);
  try {
    await recoverLiveRecordingMarkers(root, now, '', offline);
    assert.deepEqual((await scanLiveRecordingSpool(root, now)).map(row => row.filename), [healthy]);
  } finally { await chmod(bad, 0o700); }
});
