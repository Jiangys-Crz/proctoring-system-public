import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import ffprobe from 'ffprobe-static';

type Part = { filename: string | null; offsetSeconds: number; durationSeconds: number };
type Stream = { codec_type: string; codec_name: string; width?: number; height?: number; duration?: string; pix_fmt?: string };
type Media = { streams: Stream[]; video: Stream; audio: boolean; duration: number };
type Run = { parts: Part[]; signature: string | null; media?: Media; list?: string; whole?: boolean };
const exec = promisify(execFile);
const probe = () => process.env.FFPROBE_PATH || ffprobe.path;
const ffmpeg = () => process.env.FFMPEG_PATH || 'ffmpeg';
const fps = 25;
const maxMoov = 8 * 1024 * 1024;
const us = (secs: number) => Math.round(secs * 1_000_000);

async function runMedia(executable: string, args: string[], seconds = 0) {
  const { stdout, stderr } = await exec(executable, args, {
    timeout: Math.min(2_147_000_000, 120_000 + Math.ceil(seconds * 4000)), maxBuffer: 256 * 1024, windowsHide: true,
  });
  if (stderr.trim()) throw new Error('Recording media contains errors');
  return stdout;
}

async function inspect(filename: string): Promise<Media> {
  const json = JSON.parse(await runMedia(probe(), ['-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,duration:format=duration', '-of', 'json', filename]));
  const streams = json.streams as Stream[];
  const video = streams?.find(s => s.codec_type === 'video');
  const duration = Number(video?.duration) || Number(json.format?.duration);
  if (!video?.width || !video.height || video.width * video.height > 24_000_000 || !Number.isFinite(duration) || duration <= 0) {
    throw new Error('Invalid recording video');
  }
  return { streams, video, audio: streams.some(s => s.codec_type === 'audio'), duration };
}

// Compare the actual MP4 sample descriptions (including codec extradata), track
// order, display matrix and time bases. Seek over mdat, even on multi-GB input.
function boxes(parent: Buffer, type: string): Buffer[] {
  const entries: Buffer[] = [];
  for (let pos = 0; pos < parent.length;) {
    if (parent.length - pos < 8) throw new Error('Invalid MP4 child box');
    const size = parent.readUInt32BE(pos);
    if (size < 8 || size > parent.length - pos) throw new Error('Unsupported MP4 child box');
    if (parent.toString('ascii', pos + 4, pos + 8) === type) entries.push(parent.subarray(pos + 8, pos + size));
    pos += size;
  }
  return entries;
}

async function streamSignature(filename: string) {
  const file = await open(filename, 'r');
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= size;) {
      if ((await file.read(header, 0, 8, pos)).bytesRead !== 8) return null;
      let length = header.readUInt32BE(0), prefix = 8;
      if (length === 1) {
        if ((await file.read(header, 8, 8, pos + 8)).bytesRead !== 8) return null;
        length = Number(header.readBigUInt64BE(8)); prefix = 16;
      } else if (!length) length = size - pos;
      if (length < prefix || length > size - pos) return null;
      if (header.toString('ascii', 4, 8) === 'moov') {
        if (length > maxMoov) return null;
        const body = Buffer.alloc(length - prefix);
        if ((await file.read(body, 0, body.length, pos + prefix)).bytesRead !== body.length) return null;
        const hash = createHash('sha256');
        const tracks = boxes(body, 'trak');
        if (!tracks.length) return null;
        for (const track of tracks) {
          const mdia = boxes(track, 'mdia')[0], tkhd = boxes(track, 'tkhd')[0];
          const mdhd = boxes(mdia, 'mdhd')[0], offset = mdhd[0] === 1 ? 20 : 12;
          const stbl = boxes(boxes(mdia, 'minf')[0], 'stbl')[0];
          const stsd = boxes(stbl, 'stsd')[0];
          if (tkhd.length < 44 || mdhd.length < offset + 4 || stsd.length < 16) return null;
          hash.update(tkhd.subarray(-44)).update(mdhd.subarray(offset, offset + 4)).update(stsd);
        }
        return hash.digest('hex');
      }
      pos += length;
    }
    return null;
  } catch { return null; } finally { await file.close(); }
}

async function writeList(file: string, parts: Part[]) {
  const lines = ['ffconcat version 1.0'];
  for (const part of parts) {
    if (!part.filename || /[\r\n\0]/.test(part.filename) || !path.isAbsolute(part.filename)) throw new Error('Invalid recording path');
    lines.push("file '" + part.filename.replaceAll("'", "'\\''") + "'", 'duration ' + part.durationSeconds.toFixed(6));
  }
  await writeFile(file, lines.join('\n') + '\n', { mode: 0o600 });
}

const concatInput = (list: string) => ['-protocol_whitelist', 'file', '-f', 'concat', '-safe', '0', '-i', list];

// One streaming packet pass checks every source boundary, including the final
// clip. The concat demuxer alone can otherwise return success after skipping a
// bad segment, or after appending material beyond a requested end trim.
async function wholeRun(list: string, parts: Part[], media: Media) {
  if (parts.some(part => part.offsetSeconds !== 0)) return false;
  const video = media.streams.indexOf(media.video);
  const child = spawn(probe(), ['-v', 'error', '-segment_time_metadata', '1', ...concatInput(list),
    '-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=stream_index,pts_time,duration_time,flags:packet_tags',
    '-of', 'compact=p=0:nk=0'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const finished = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  // Attach immediately so a missing executable cannot produce an unhandled rejection while stdout drains.
  void finished.catch(() => {});
  let errors = false, index = -1, start = 0, min = Infinity, end = -Infinity, firstKey = false, valid = true;
  child.stderr.on('data', () => { errors = true; });
  const duration = parts.reduce((sum, part) => sum + part.durationSeconds, 0);
  const timeout = setTimeout(() => child.kill('SIGKILL'), Math.min(2_147_000_000, 120_000 + duration * 1000));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const complete = () => firstKey && Math.abs(min - start / 1e6) <= 0.05
    && Math.abs(end - start / 1e6 - parts[index].durationSeconds) <= 0.05;
  try {
    for await (const line of lines) {
      if (!line.startsWith('stream_index=')) continue;
      const tag = /\|tag:lavf\.concat(?:dec)?\.start_time=(-?\d+)/.exec(line);
      const pts = /\|pts_time=([-\d.]+)/.exec(line);
      const packetDuration = /\|duration_time=([\d.]+)/.exec(line);
      if (!tag || !pts || /\|flags=[^|]*C/.test(line) || !line.startsWith('stream_index=' + video + '|')) { valid = false; continue; }
      const incoming = Number(tag[1]);
      if (index === -1 || incoming !== start) {
        if (index >= 0 && !complete()) valid = false;
        const next = index < 0 ? 0 : start + us(parts[index].durationSeconds);
        index++;
        if (index >= parts.length || incoming !== next) { valid = false; break; }
        start = incoming; min = Infinity; end = -Infinity; firstKey = /\|flags=K/.test(line);
      }
      const timestamp = Number(pts[1]);
      min = Math.min(min, timestamp);
      end = Math.max(end, timestamp + Number(packetDuration?.[1] || 0));
    }
    if (!valid) child.kill();
    const code = await finished;
    return code === 0 && !errors && valid && index === parts.length - 1 && complete();
  } finally { lines.close(); clearTimeout(timeout); child.kill(); }
}

function framesBetween(start: number, end: number) {
  return Math.round(end * fps) - Math.round(start * fps);
}

function compactTimestampRounding(timeline: Part[]) {
  const parts: Part[] = [];
  let elapsed = 0;
  for (const [index, input] of timeline.entries()) {
    const part = { ...input }, previous = parts.at(-1);
    if (!part.filename && previous?.filename && timeline[index + 1]?.filename && part.durationSeconds <= 0.002
      && framesBetween(elapsed, elapsed + part.durationSeconds) === 0) {
      // Native names use microseconds but DB interval bounds use milliseconds.
      // Preserve wall time in the concat duration when the gap has no black frame.
      previous.durationSeconds += part.durationSeconds;
    } else {
      if (part.filename && previous?.filename && part.offsetSeconds <= 0.002
        && framesBetween(elapsed - part.offsetSeconds, elapsed) === 0) part.offsetSeconds = 0;
      parts.push(part);
    }
    elapsed += part.durationSeconds;
  }
  return parts;
}

export async function renderFullRecording(timeline: Part[], directory: string): Promise<{ filename: string; size: number }> {
  if (!timeline.length || timeline.some(p => !Number.isFinite(p.durationSeconds) || p.durationSeconds <= 0
    || !Number.isFinite(p.offsetSeconds) || p.offsetSeconds < 0
    || (p.filename !== null && (!path.isAbsolute(p.filename) || /[\r\n\0]/.test(p.filename))))) throw new Error('Invalid recording timeline');
  const parts = compactTimestampRounding(timeline);
  const total = parts.reduce((sum, part) => sum + part.durationSeconds, 0);
  if (!Number.isSafeInteger(us(total))) throw new Error('Invalid recording duration');
  const work = await mkdtemp(path.join(directory, 'render-'));
  const staged = path.join(work, 'output.mp4');
  const outfile = path.join(directory, 'full-' + randomUUID() + '.mp4');
  const meta = new Map<string, Media>();
  const runs: Run[] = [];
  try {
    for (const part of parts) {
      const signature = part.filename && await streamSignature(part.filename);
      const previous = runs.at(-1);
      if (part.filename && signature && !part.offsetSeconds && previous?.signature === signature && !previous.parts[0].offsetSeconds) {
        previous.parts.push(part); continue;
      }
      runs.push({ parts: [part], signature });
    }
    for (const [index, unit] of runs.entries()) {
      const first = unit.parts[0];
      if (!first.filename) continue;
      const key = unit.signature || first.filename;
      unit.media = meta.get(key) || await inspect(first.filename);
      meta.set(key, unit.media);
      unit.list = path.join(work, 'source-' + index + '.txt');
      await writeList(unit.list, unit.parts);
      unit.whole = await wholeRun(unit.list, unit.parts, unit.media);
    }
    const first = runs[0];
    const copy = runs.length === 1 && first.whole && first.media?.video.codec_name === 'h264'
      && first.media.video.pix_fmt === 'yuv420p' && first.media.streams.every(s => s.codec_type === 'video' || s.codec_name === 'aac');
    const base = ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-y'];
    const verify = async (filename: string, seconds: number, audio: boolean) => {
      const output = await inspect(filename);
      const audioSeconds = Number(output.streams.find(stream => stream.codec_type === 'audio')?.duration);
      if (output.video.codec_name !== 'h264' || output.audio !== audio || Math.abs(output.duration - seconds) > 0.085
        || (audio && (!Number.isFinite(audioSeconds) || Math.abs(audioSeconds - seconds) > 0.1))) {
        throw new Error('Incomplete recording output');
      }
    };
    if (copy) {
      // AAC priming around reconnects can produce overlapping audio timestamps
      // even with identical codec parameters. Keep the video samples in that case.
      const audioModes = first.media!.audio ? [['-c:a', 'copy'], ['-c:a', 'aac', '-af', 'aresample=48000:async=1:first_pts=0']] : [['-an']];
      for (const audioArgs of audioModes) {
        try {
          await runMedia(ffmpeg(), [...base, ...concatInput(first.list!), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy',
            ...audioArgs, '-movflags', '+faststart', staged], total);
          await verify(staged, total, first.media!.audio);
          // A remux only sees packets. Verify that their contents decode before
          // the archive can become authoritative and raw sources can be retired.
          await runMedia(ffmpeg(), [...base, '-err_detect', 'explode', '-threads', '2', '-i', staged,
            '-map', '0:v:0', '-map', '0:a:0?', '-f', 'null', '-'], total);
          break;
        } catch { await rm(staged, { force: true }); }
      }
    }
    if (!copy || !(await stat(staged).catch(() => null))) {
      const audio = runs.some(run => run.media?.audio);
      const target = [...meta.values()].map(m => m.video).sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
      const width = Math.ceil((target?.width || 1280) / 2) * 2, height = Math.ceil((target?.height || 720) / 2) * 2;
      const normalized: Part[] = [];
      let elapsed = 0;
      for (const run of runs) {
        // A verified run needs just one encoder, even if it contains thousands of native segments.
        const pieces = run.whole ? [run.parts] : run.parts.map(p => [p]);
        for (const piece of pieces) {
          const source = piece[0], duration = piece.reduce((sum, p) => sum + p.durationSeconds, 0);
          const start = elapsed; elapsed += duration;
          const frames = framesBetween(start, elapsed);
          if (!frames) continue;
          const seconds = frames / fps;
          const output = path.join(work, 'part-' + normalized.length + '.mov');
          const media = source.filename ? (run.whole ? run.media! : await inspect(source.filename)) : undefined;
          if (media && !run.whole && media.duration + 0.05 < source.offsetSeconds + duration) throw new Error('Recording source is shorter than its timeline');
          const input = run.whole ? concatInput(run.list!) : source.filename
            ? ['-ss', String(source.offsetSeconds), '-protocol_whitelist', 'file', '-i', source.filename]
            : ['-f', 'lavfi', '-i', 'color=black:s=' + width + 'x' + height + ':r=' + fps];
          if (audio && !media?.audio) input.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          const vf = 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease,pad=' + width + ':' + height
            + ':(ow-iw)/2:(oh-ih)/2,setsar=1,fps=' + fps + ':start_time=0,tpad=stop_mode=clone:stop_duration=0.05';
          await runMedia(ffmpeg(), [...base, '-err_detect', 'explode', '-threads', '2', ...input, '-filter_threads', '2', '-map', '0:v:0',
            '-vf', vf, '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast', '-crf', '18', '-bf', '0', '-pix_fmt', 'yuv420p',
            ...(audio ? ['-map', media?.audio ? '0:a:0' : '1:a:0', '-af', 'aresample=48000:async=1:first_pts=0,apad',
              '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le'] : ['-an']), '-t', seconds.toFixed(6), output], seconds);
          await verify(output, seconds, audio);
          normalized.push({ filename: output, offsetSeconds: 0, durationSeconds: seconds });
        }
      }
      if (!normalized.length) throw new Error('Recording is shorter than one frame');
      const list = path.join(work, 'normalized.txt'); await writeList(list, normalized);
      await runMedia(ffmpeg(), [...base, ...concatInput(list), '-map', '0:v:0', '-c:v', 'copy',
        ...(audio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k'] : ['-an']), '-movflags', '+faststart', staged], total);
      await verify(staged, total, audio);
    }
    const { size } = await stat(staged);
    if (!size) throw new Error('Empty recording output');
    await rename(staged, outfile);
    return { filename: outfile, size };
  } finally { await rm(work, { recursive: true, force: true }); }
}
