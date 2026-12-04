import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fullRecordingTimeline, storedRecordingSpans } from '../src/lib/full-recording-archive';

function box(type: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(head.length + data.length);
  head.write(type, 4);
  return Buffer.concat([head, data]);
}

test('older wall-clock indexes preserve native frames, missing intervals, and independent publisher epochs', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'archive-timeline-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = new Map<string, string>();
  const rows = [];
  const base = Date.UTC(2026, 0, 1);
  async function source(run: number, seq: number, wallMs: number, dtsMs: number, durationMs = 3000) {
    const key = run + '-' + seq;
    const filename = path.join(directory, key + '.mp4');
    const data = Buffer.alloc(44);
    data.fill(run, 4, 20);
    data.writeBigUInt64BE(BigInt(seq), 20);
    data.writeBigInt64BE(BigInt(dtsMs) * 1_000_000n, 28);
    data.writeBigInt64BE(BigInt(base + wallMs) * 1_000_000n, 36);
    await writeFile(filename, box('moov', box('udta', box('mtxi', data))));
    files.set(key, filename);
    return { sessionId: 'session', objectPath: key, startedAt: new Date(base + wallMs), endedAt: new Date(base + wallMs + durationMs) };
  }
  rows.push(await source(1, 0, 0, 0), await source(1, 1, 995, 3000), await source(1, 2, 3995, 6000), await source(1, 3, 6994, 9000, 2900));
  // The next publisher starts its own clock. Its missing second segment stays black.
  rows.push(await source(2, 0, 14000, 0), await source(2, 2, 18500, 6000));
  // A reconnect's first packet arrives before its predecessor's buffered tail ends.
  rows.push(await source(3, 0, 22500, 0, 1000));
  const spans = await storedRecordingSpans(rows, files);
  assert.deepEqual(spans.map(s => s.start - base), [0, 3000, 6000, 9000, 14000, 20000, 23000]);
  const plan = fullRecordingTimeline(spans, base, base + 24000);
  assert.deepEqual(plan.parts.filter(p => p.key === null).map(p => p.durationSeconds), [2.1, 3]);
  assert.ok(plan.parts.filter(p => p.key).every(p => p.offsetSeconds === 0));
});
