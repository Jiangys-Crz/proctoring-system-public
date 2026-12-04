// Run with FFMPEG_PATH/FFPROBE_PATH pointing at binaries with the libx264 encoder.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, copyFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { evidenceWindow } from '../src/lib/evidence-window';
import { renderIncidentMovie, incidentMovieResponse, incidentMovieKey } from '../src/lib/incident-video';
import { findIncidentFile, saveIncidentFile } from '../src/lib/incident-video-cache';

const root = await mkdtemp(path.join(os.tmpdir(), 'incident-media-qa-'));
process.env.PROCTOR_UPLOAD_DIR = root;
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const alert = { id: 'incident-qa', type: 'SCREEN_SWITCH', sessionId: 's', createdAt: new Date('2026-10-18T12:00:50Z') };
function segment(id: string, offset: number, length: number) {
  return { id, channel: 'DESKTOP_SCREEN', sessionId: 's', startedAt: new Date(+alert.createdAt + offset * 1000),
    endedAt: new Date(+alert.createdAt + (offset + length) * 1000), objectPath: path.join(root, id) };
}
function rgb(file: string, time: number) {
  return [...execFileSync(ffmpeg, ['-v','error','-ss',String(time),'-i',file,'-frames:v','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-'])];
}
try {
  const red = segment('red.mp4', -12, 12), blue = segment('blue.webm', 0, 13);
  execFileSync(ffmpeg, ['-v','error','-f','lavfi','-i','color=red:s=128x96:r=25','-f','lavfi','-i','sine=frequency=1000','-t','12','-c:v','libx264','-c:a','aac',red.objectPath]);
  execFileSync(ffmpeg, ['-v','error','-f','lavfi','-i','color=blue:s=200x150:r=15','-t','13','-c:v','libvpx-vp9','-an',blue.objectPath]);
  const render = (sources: ReturnType<typeof segment>[]) => renderIncidentMovie(evidenceWindow(alert, sources), copyFile);
  assert.equal(await render([]), null);
  for (const [withGap, blueStart] of [[false, 0], [true, 4]] as const) {
    const clips = [red, segment(blue.id, blueStart, 13)];
    const movie = await render(clips);
    assert.ok(movie); assert.equal(movie.partial, withGap);
    const file = path.join(root, withGap ? 'partial.mp4' : 'complete.mp4');
    await writeFile(file, new Uint8Array(await movie.body.arrayBuffer()));
    const info = JSON.parse(execFileSync(ffprobe, ['-v','error','-show_streams','-show_format','-of','json',file],{encoding:'utf8'}));
    assert.ok(Math.abs(Number(info.format.duration)-20)<0.08);
    assert.ok(info.streams.some((s:{codec_name:string})=>s.codec_name==='h264'));
    assert.ok(info.streams.some((s:{codec_name:string})=>s.codec_name==='aac'));
    const a=rgb(file,8), b=rgb(file,17);assert.ok(a[0]>130 && a[2]<40);assert.ok(b[2]>130 && b[0]<40);
    if (withGap) assert.ok(rgb(file,12).every(n=>n<12));
    const key=incidentMovieKey(alert.id,evidenceWindow(alert,clips)), expires=Date.now()+86400000;
    const cacheFile=await saveIncidentFile(alert.id,expires,key,movie);
    assert.deepEqual(await findIncidentFile(alert.id,expires,key),cacheFile);
    const range=await incidentMovieResponse(new Request('https://local.test/video',{headers:{range:'bytes=0-31'}}),cacheFile,key,'test.mp4',true);
    assert.equal(range.status,206);assert.equal((await range.arrayBuffer()).byteLength,32);assert.match(range.headers.get('content-disposition')!,/attachment/);
  }
  console.log('PASS incident MP4 full/gap/empty, mixed MP4/WebM and audio, 20 seconds, frame colors, persistent reuse and Range');
} finally { await rm(root,{recursive:true,force:true}); }
