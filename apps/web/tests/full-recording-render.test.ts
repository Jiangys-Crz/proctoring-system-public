import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffprobe from 'ffprobe-static';
import { renderFullRecording } from '../src/lib/full-recording-render';

const exec = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const probe = process.env.FFPROBE_PATH || ffprobe.path;
const part = (filename: string | null, durationSeconds: number, offsetSeconds = 0) => ({ filename, durationSeconds, offsetSeconds });
const haveFfmpeg = exec(ffmpeg, ['-version']).then(() => true, () => false);
async function sample(dir: string, color: string, audio = false, size = '96x64') {
  const name = path.join(dir, `源 '${color}.mp4`);
  const args = ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=' + size + ':r=25'];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=48000');
  await exec(ffmpeg, [...args, '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-bf', '0', ...(audio ? ['-c:a', 'aac'] : []), '-movflags', 'frag_keyframe+empty_moov+default_base_moof', name]);
  return name;
}

async function setup(t: { after(f: () => Promise<void>): void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'full-recording-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('compatible continuous H264 segments retain the encoded samples in one seekable MP4', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t);
  const source = await sample(dir, 'red');
  const result = await renderFullRecording([part(source, 2), part(source, 2), part(source, 2)], dir);
  assert.equal((await stat(result.filename)).size, result.size);
  const hashes = async (file: string) => (await exec(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_packets',
    '-show_entries', 'packet=data_hash', '-show_data_hash', 'sha256', '-of', 'csv=p=0', file])).stdout.trim().split('\n');
  const original = await hashes(source), saved = await hashes(result.filename);
  // concat converts the first access unit's SPS/PPS framing. Predicted frames
  // must nevertheless remain byte-identical across all three original GOPs.
  assert.equal(saved.length, 3 * original.length);
  for (let i = 0; i < 3; i++) assert.deepEqual(saved.slice(i * original.length + 1, (i + 1) * original.length), original.slice(1));
});

test('continuous native H264/AAC tracks retain audio through the final segment', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t);
  const first = await sample(dir, 'red', true), second = await sample(dir, 'blue', true);
  const duration = Number((await exec(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration',
    '-of', 'default=nw=1:nk=1', first])).stdout.trim());
  const result = await renderFullRecording([part(first, duration), part(second, duration)], dir);
  const metadata = JSON.parse((await exec(probe, ['-v', 'error', '-show_streams', '-of', 'json', result.filename])).stdout);
  assert.deepEqual(metadata.streams.map((s: { codec_name: string }) => s.codec_name), ['h264', 'aac']);
  for (const stream of metadata.streams) assert.ok(Math.abs(Number(stream.duration) - 2 * duration) <= 0.065);
  const original = (await exec(probe, ['-v', 'error', '-select_streams', 'a:0', '-show_packets', '-show_entries', 'packet=data_hash',
    '-show_data_hash', 'sha256', '-of', 'csv=p=0', second])).stdout.trim().split('\n');
  const saved = (await exec(probe, ['-v', 'error', '-select_streams', 'a:0', '-show_packets', '-show_entries', 'packet=data_hash',
    '-show_data_hash', 'sha256', '-of', 'csv=p=0', result.filename])).stdout.trim().split('\n');
  assert.deepEqual(saved.slice(-10), original.slice(-10));
});

test('black disconnect, trimmed non-keyframes, different dimensions and missing audio render on a single timeline', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t);
  const red = await sample(dir, 'red', true), blue = await sample(dir, 'blue', false, '64x96');
  const result = await renderFullRecording([part(red, 0.8, 0.2), part(null, 1), part(blue, 1.2, 0.16)], dir);
  const meta = JSON.parse((await exec(probe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', result.filename])).stdout);
  assert.deepEqual(meta.streams.map((s: { codec_name: string }) => s.codec_name), ['h264', 'aac']);
  assert.ok(Math.abs(Number(meta.format.duration) - 3) <= 0.06);
  for (const [time, color] of [[0.4, 'red'], [1.3, 'black'], [2.5, 'blue']] as const) {
    const pixel = (await exec(ffmpeg, ['-v', 'error', '-ss', String(time), '-i', result.filename, '-frames:v', '1',
      '-vf', 'crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout;
    assert.ok(color === 'black' ? Math.max(...pixel) < 20 : (color === 'red' ? pixel[0] : pixel[2]) > 200, time + ' ' + [...pixel]);
  }
});

test('shorter or broken sources fail atomically and all input bytes survive', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t), good = await sample(dir, 'green'), broken = path.join(dir, 'broken.mp4');
  await writeFile(broken, 'not a recording');
  const bytes = await readFile(good);
  const damaged = path.join(dir, 'damaged.mp4'), corrupt = Buffer.from(bytes);
  const mdat = corrupt.indexOf('mdat');
  assert.ok(mdat > 4);
  corrupt.fill(0, mdat + 4, mdat - 4 + corrupt.readUInt32BE(mdat - 4));
  await writeFile(damaged, corrupt);
  await assert.rejects(renderFullRecording([part(good, 3)], dir));
  await assert.rejects(renderFullRecording([part(good, 2), part(broken, 2)], dir));
  await assert.rejects(renderFullRecording([part(good, 2), part(damaged, 2)], dir));
  assert.deepEqual(await readFile(good), bytes);
  assert.deepEqual((await readdir(dir)).sort(), [good, broken, damaged].map(f => path.basename(f)).sort());
});

test('more than one thousand native segments produce a multi-hour recording', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t), source = path.join(dir, 'native.mp4');
  await exec(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=32x32:r=1', '-t', '12',
    '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-bf', '0', '-movflags', 'frag_keyframe+empty_moov', source]);
  const count = 1001;
  const result = await renderFullRecording(Array.from({ length: count }, () => part(source, 12)), dir);
  const duration = Number((await exec(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration',
    '-of', 'default=nw=1:nk=1', result.filename])).stdout.trim());
  assert.equal(duration, 12 * count);
});

test('database rounding at a native boundary keeps encoded frames but a real one-frame disconnect stays black', async t => {
  if (!await haveFfmpeg) return t.skip('FFmpeg unavailable');
  const dir = await setup(t), native = await sample(dir, 'yellow');
  const output = await renderFullRecording([part(native, 2), part(null, 0.001), part(native, 1.999, 0.001)], dir);
  const hashes = async (file: string) => (await exec(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_packets',
    '-show_entries', 'packet=data_hash', '-show_data_hash', 'sha256', '-of', 'csv=p=0', file])).stdout.trim().split('\n');
  const source = await hashes(native), recorded = await hashes(output.filename);
  assert.deepEqual(recorded.slice(source.length + 1), source.slice(1));
  const withGap = await renderFullRecording([part(native, 2), part(null, 0.04), part(native, 2)], dir);
  const black = (await exec(ffmpeg, ['-v', 'error', '-ss', '2.0', '-i', withGap.filename, '-frames:v', '1', '-vf', 'scale=1:1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout;
  assert.equal(black.length, 3);
  assert.ok(Math.max(...black) < 20);
});
