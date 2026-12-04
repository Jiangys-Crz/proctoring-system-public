import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { nativeRecordingTimeMs, readNativeRecordingClock } from '../src/lib/native-recording-clock';

const streamId = 'b0a5e0feb6424299a235db2414180d1a';
const ntpNs = 1_796_385_000_123_456_789n;
function clock(sequence: bigint, dtsNs: bigint, ntp: bigint) {
  const payload = Buffer.alloc(44);
  Buffer.from(streamId, 'hex').copy(payload, 4);
  payload.writeBigUInt64BE(sequence, 20);
  payload.writeBigInt64BE(dtsNs, 28);
  payload.writeBigInt64BE(ntp, 36);
  return payload;
}

function box(name: string, ...children: Buffer[]) {
  const size = 8 + children.reduce((total, child) => total + child.length, 0);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size);
  header.write(name, 4, 'latin1');
  return Buffer.concat([header, ...children]);
}
const moov = (...tags: Buffer[]) => box('moov', box('mvhd'), box('trak'), box('mvex'), box('udta', ...tags));

async function directory(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'native-recording-clock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('native DTS aligns past and future samples to the same wall clock with millisecond rounding', () => {
  const wall = new Date('2026-12-04T11:00:00Z').getTime();
  const anchor = (1n << 60n) + 123_456n;
  for (const [ns, ms] of [[0n, 0], [499_999n, 0], [-499_999n, 0], [500_000n, 1], [-500_000n, -1],
    [3_000_500_001n, 3001], [-3_000_500_001n, -3001]] as const) {
    assert.equal(nativeRecordingTimeMs(wall, anchor, anchor + ns), wall + ms);
  }
  assert.throws(() => nativeRecordingTimeMs(NaN, 0n, 0n), RangeError);
  assert.throws(() => nativeRecordingTimeMs(wall + 0.5, 0n, 0n), RangeError);
  assert.throws(() => nativeRecordingTimeMs(8_640_000_000_000_000, 0n, 1_000_000n), RangeError);
  assert.throws(() => nativeRecordingTimeMs(-8_640_000_000_000_000, 0n, -1_000_000n), RangeError);
});

test('MediaMTX fMP4 initialization distinguishes the capture clock from per-fragment relative timestamps', async t => {
  const root = await directory(t);
  // The first two filename/absolute clocks were only ~1 s apart, even though
  // the continuous media stream advanced by exactly 3 s at every boundary.
  const drifted = [0n, 999_176_000n, 3_997_841_000n, 6_996_989_000n];
  for (const [i, delta] of drifted.entries()) {
    const segmentNumber = BigInt(i);
    const dtsNs = 3_000_000_000n * segmentNumber;
    const file = path.join(root, i + '.mp4');
    await writeFile(file, Buffer.concat([box('ftyp'), moov(box('mtxi', clock(segmentNumber, dtsNs, ntpNs + delta))),
      box('moof', box('traf', box('tfdt', Buffer.alloc(8)))), box('mdat')]));
    assert.deepEqual(await readNativeRecordingClock(file), { streamId, segmentNumber, dtsNs, ntpNs: ntpNs + delta });
  }
});

test('skips a large media box by seeking and preserves full signed timestamps and unsigned sequence numbers', async t => {
  const file = path.join(await directory(t), 'large.mp4');
  const mediaEnd = 128 * 1024 * 1024;
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1); header.write('mdat', 4); header.writeBigUInt64BE(BigInt(mediaEnd), 8);
  const sequence = (1n << 63n) + 5n, dtsNs = -1_250_000_001n;
  const handle = await open(file, 'w');
  try {
    await handle.write(header, 0, header.length, 0);
    const init = moov(box('mtxi', clock(sequence, dtsNs, ntpNs)));
    await handle.write(init, 0, init.length, mediaEnd);
  } finally { await handle.close(); }
  assert.deepEqual(await readNativeRecordingClock(file), { streamId, segmentNumber: sequence, dtsNs, ntpNs });
});

test('absent, misplaced, malformed, duplicate and unsupported recording clocks fall back without scanning sample payloads', async t => {
  const file = path.join(await directory(t), 'source.mp4');
  const payload = clock(1n, 0n, ntpNs), valid = box('mtxi', payload), future = Buffer.from(payload);
  future[0] = 1;
  const oversized = Buffer.from(valid); oversized.writeUInt32BE(0xffff_ffff);
  const extended = Buffer.alloc(16, 0xff); extended.writeUInt32BE(1); extended.write('udta', 4);
  for (const source of [
    moov(), box('mdat', valid), box('moov', valid), moov(box('mtxi', Buffer.alloc(44))),
    moov(box('mtxi', payload.subarray(0, 43))), moov(oversized), moov(valid, valid),
    moov(box('mtxi', future)), moov(valid, Buffer.from([0])), box('moov', extended),
    Buffer.concat([...Array.from({ length: 130 }, () => box('free')), moov(valid)]),
  ]) {
    await writeFile(file, source);
    assert.equal(await readNativeRecordingClock(file), null);
  }
  assert.equal(await readNativeRecordingClock(file + '.missing'), null);
  await assert.rejects(readNativeRecordingClock(path.join(file, 'child')), { code: 'ENOTDIR' });
});
