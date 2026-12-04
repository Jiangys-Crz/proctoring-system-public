import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { auditReactionFrameTiming, reactionIncompleteReason } from '../src/lib/reaction-frame-timing';
const frames = (values: number[]) => values.map(value => ({ best_effort_timestamp_time: value.toFixed(3) }));
test('continuous 20 fps capture is complete on the requested interval', () => {
  const audit = auditReactionFrameTiming(frames(Array.from({length:201},(_,i)=>i/20)), 3, 5);
  assert.equal(audit.complete, true); assert.equal(audit.decodedFrames, 201);
});
test('a decodable 10 second clip throttled to 1 fps is incomplete inside the requested tail', () => {
  const audit = auditReactionFrameTiming(frames([0,.05,.1,.15,.2,.25,.3,.35,.4,.927,1.936,2.927,3.935,4.927,5.932,6.942,7.928,8.938,9.932]), 0, 5.026);
  assert.equal(audit.complete, false); assert.equal(audit.issue, 'FRAME_CADENCE_INCOMPLETE');
  assert.equal(audit.gaps.length, 5); assert.ok(audit.gaps.every(gap=>gap.to<=5.026));
});
test('slow sampling outside the selected interval does not condemn valid selected footage', () => {
  const pts = [0,1,2,3,...Array.from({length:141},(_,i)=>3.5+i/20)];
  assert.equal(auditReactionFrameTiming(frames(pts), 8.607, 1.338).complete, true);
  assert.equal(auditReactionFrameTiming(frames([0,.05,.1,.15,.2,1.2]), 0, .2).complete, true);
  assert.equal(auditReactionFrameTiming(frames([0,.05,.1,.15,.2,1.2]), .5, .5).complete, false);
});
test('nonzero PTS is normalized; duplicate, missing, decreasing and nonfinite PTS fail closed', () => {
  assert.equal(auditReactionFrameTiming(frames([4,4.05,4.1,4.15]), 0, .1).complete, true);
  for (const input of [[],frames([0]),frames([0,0]),frames([.1,0]),frames([0,NaN]),[{},{}]]) assert.equal(auditReactionFrameTiming(input, 0, 1).complete, false);
});
test('specific incomplete causes retain clock/gap/duration checks and distinguish undersampling', () => {
  const report = (issues: string[], gaps: unknown[] = []) => [{complete:false,issues,gaps}];
  assert.equal(reactionIncompleteReason(report(['DURATION_MISMATCH:s','FRAME_CADENCE_INCOMPLETE:s'])), 'VIDEO_FRAME_CADENCE_INCOMPLETE');
  assert.equal(reactionIncompleteReason(report(['CLOCK_UNCERTAIN:s'])), 'VIDEO_CLOCK_UNCERTAIN');
  assert.equal(reactionIncompleteReason(report([], [{}])), 'VIDEO_INTERVAL_MISSING');
  assert.equal(reactionIncompleteReason(report(['DURATION_MISMATCH:s'])), 'VIDEO_DURATION_MISMATCH');
  assert.equal(reactionIncompleteReason([{complete:true,issues:[],gaps:[]}] ), null);
});
test('a long final packet hold cannot masquerade as further captured samples', () => {
  const source = [{best_effort_timestamp_time:'0',pkt_duration_time:'.05'}, {best_effort_timestamp_time:'.05',pkt_duration_time:'9.95'}];
  const audit = auditReactionFrameTiming(source, 0, 10);
  assert.equal(audit.complete, false); assert.equal(audit.issue, 'FRAME_CADENCE_INCOMPLETE');
  assert.deepEqual(audit.gaps, [{from:.05,to:10,sourceIntervalSeconds:9.95}]);
  assert.equal(auditReactionFrameTiming(source, 0, .1).complete, true);
});
test('a sub-tolerance interval with no retained frame is not complete black footage', () => {
  const audit = auditReactionFrameTiming(frames([0,1,2]), .4, .2);
  assert.equal(audit.complete, false); assert.equal(audit.selectedFrames, 0);
  assert.equal(audit.issue, 'FRAME_TIMING_UNVERIFIED');
});
test('legitimate irregular VFR sampling and a normal final-frame tail remain valid', () => {
  const source = frames([7,7.04,7.16,7.21,7.4,7.59,7.71,7.89]);
  assert.equal(auditReactionFrameTiming(source, .16, .7).complete, true);
  assert.equal(auditReactionFrameTiming(source, .71, .25).complete, true);
  assert.equal(auditReactionFrameTiming(frames([0,.24,.48,.72,.96]), .25, .5).complete, true);
  assert.equal(auditReactionFrameTiming(frames([4,4.05,4.1]), .05, .01).complete, true, 'Decimal nonzero PTS normalization does not lose an exact starting frame');
});
test('actual FFmpeg VFR trim keeps its leading black interval on the shared timeline', async t => {
  const { probeReactionFrameTiming, renderReactionTimeline } = await import('../src/lib/reaction-media');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'reaction-vfr-test-'));
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const invoke = (args: string[]) => {
    const result = spawnSync(ffmpeg, ['-nostdin','-hide_banner','-v','error',...args], {windowsHide:true, maxBuffer:1024*1024});
    assert.equal(result.status, 0, 'Controlled FFmpeg invocation must succeed');
    return result.stdout;
  };
  try {
    const source = path.join(directory, 'vfr.mkv');
    // Real retained PTS: 0,.24,.48,.72,.96. Selecting [.25,.75) must
    // preserve .23 seconds before the first retained frame, not pull it to 0.
    invoke(['-f','lavfi','-i','color=c=red:s=32x32:r=25:d=1','-vf',"select='not(mod(n,6))'",'-fps_mode','vfr','-c:v','ffv1',source]);
    const timing = await probeReactionFrameTiming(source, .25, .5);
    assert.equal(timing.complete, true);
    const report = {complete:true,issues:[] as string[],gaps:[],slices:[{id:'vfr',from:.25,duration:.5,timelineStart:0}]};
    const rendered = await renderReactionTimeline(report, .5, async()=>source, directory, 'render');
    assert.ok(rendered); assert.equal(report.complete, true);
    const pixels = invoke(['-i',rendered.output,'-vf','scale=1:1:flags=area,format=rgb24','-f','rawvideo','-']);
    const colours = Array.from({length:pixels.length/3},(_,i)=>[pixels[i*3],pixels[i*3+1],pixels[i*3+2]]);
    const firstPicture = colours.findIndex(([red,green,blue]) => red>50 && red>green*2 && red>blue*2);
    assert.ok(firstPicture >= 5 && firstPicture <= 7, `First source frame must remain at 0.23s +/- one 25fps frame; got frame ${firstPicture}`);
    assert.ok(colours.slice(0,firstPicture).every(rgb=>rgb.every(value=>value<8)), 'Leading interval must actually decode black');
    assert.equal(colours.length, 13, 'Quantized common timeline remains 13 frames / 0.52s');
    assert.ok(Math.abs(rendered.probe.duration-.52)<.001);
    t.diagnostic(`Actual decoded leading black: ${firstPicture} frames / ${(firstPicture/25).toFixed(3)}s; first nonblack frame index=${firstPicture}; total=${colours.length} frames / ${rendered.probe.duration}s`);
  } finally {
    const actual = await realpath(directory), parent = await realpath(os.tmpdir());
    assert.equal(path.dirname(actual), parent); assert.ok(path.basename(actual).startsWith('reaction-vfr-test-'));
    await rm(actual,{recursive:true,force:true});
  }
});

test('captured clips and a missing interval join on one frame clock with aligned audio', async () => {
  const { renderReactionTimeline, runMedia } = await import('../src/lib/reaction-media');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'reaction-concat-test-'));
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  try {
    const desktop = path.join(directory, 'desktop.mp4');
    await runMedia(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=25:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', desktop]);
    const report = { complete: false, issues: [] as string[], gaps: [], slices: [
      { id: 'first', from: 0, duration: 0.4, timelineStart: 0 },
      { id: 'second', from: 0.4, duration: 0.4, timelineStart: 0.8 },
    ] };
    const rendered = await renderReactionTimeline(report, 1.2, async () => desktop, directory, 'joined');
    assert.ok(rendered);
    assert.deepEqual(rendered.pieces.map(piece => piece.frames), [10, 10, 10]);
    const { streams } = JSON.parse(await runMedia(ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,nb_frames,duration,start_time', '-of', 'json', rendered.output,
    ]));
    const video = streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
    const audio = streams.find((stream: { codec_type: string }) => stream.codec_type === 'audio');
    assert.equal(Number(video.nb_frames), 30);
    assert.equal(Number(video.duration), 1.2);
    assert.equal(Number(audio.start_time), 0);
    assert.ok(Math.abs(Number(audio.duration) - 1.2) < 0.03);
    const colors = spawnSync(ffmpeg, ['-v', 'error', '-i', rendered.output, '-vf', 'scale=1:1,format=rgb24',
      '-f', 'rawvideo', '-'], { maxBuffer: 64 * 1024 });
    assert.equal(colors.status, 0);
    for (let frame = 0; frame < 30; frame++) {
      assert.equal(colors.stdout[frame * 3] > 128, frame < 10 || frame >= 20);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('unavailable frame timing leaves decodable source footage in a partial Reaction', async () => {
  const { probeReactionFrameTiming, renderReactionTimeline, runMedia } = await import('../src/lib/reaction-media');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'reaction-timing-fallback-'));
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  try {
    const source = path.join(directory, 'source.mp4');
    await runMedia(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:r=25:d=1', '-c:v', 'libx264', source]);
    const originalProbe = process.env.FFPROBE_PATH;
    let timing;
    try {
      process.env.FFPROBE_PATH = path.join(directory, 'unavailable-ffprobe');
      timing = await probeReactionFrameTiming(source, 0, 1);
    } finally {
      if (originalProbe === undefined) delete process.env.FFPROBE_PATH;
      else process.env.FFPROBE_PATH = originalProbe;
    }
    assert.equal(timing.complete, false);
    assert.equal(timing.issue, 'FRAME_TIMING_UNVERIFIED');
    const report = { complete: timing.complete, issues: [timing.issue], gaps: [], slices: [
      { id: 'source', from: 0, duration: 1, timelineStart: 0 },
    ] };
    const rendered = await renderReactionTimeline(report, 1, async () => source, directory, 'partial');
    assert.ok(rendered);
    const pixel = spawnSync(ffmpeg, ['-v', 'error', '-ss', '0.5', '-i', rendered.output, '-frames:v', '1',
      '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    assert.equal(pixel.status, 0);
    assert.ok(pixel.stdout[0] > 128 && pixel.stdout[1] < 32 && pixel.stdout[2] < 32);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
