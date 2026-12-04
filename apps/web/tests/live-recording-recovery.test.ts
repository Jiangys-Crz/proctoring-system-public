import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ingestLiveRecordings, LIVE_RECORDING_RETENTION_MS, liveSegmentTime, recoverLiveRecordingMarkers } from '../src/lib/live-recordings';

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
