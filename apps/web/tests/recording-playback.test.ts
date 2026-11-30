import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordingPlaybackParts, type RecordingSegment } from '../src/lib/recording-playback';

const time = (seconds: number) => new Date(Date.UTC(2026, 10, 30) + seconds * 1000).toISOString();
const segment = (id: string, start: number, end: number): RecordingSegment => ({ id, channel: 'DESKTOP_SCREEN', objectPath: `${id}.mp4`, startedAt: time(start), endedAt: time(end) });
const range = (start: number, end: number, segment?: RecordingSegment) => ({ start: Date.parse(time(start)), end: Date.parse(time(end)), ...(segment ? { segment } : {}) });

test('recording playback preserves leading, intermediate and trailing offline gaps', () => {
  const first = segment('first', 2, 10), second = segment('second', 17, 45);
  assert.deepEqual(recordingPlaybackParts([second, first], time(0), time(60)), [range(0, 2), range(2, 10, first), range(10, 17), range(17, 45, second), range(45, 60)]);
});

test('recording playback clips overlap and does not replay overlapping seconds', () => {
  const first = segment('first', 0, 25), second = segment('second', 20, 70);
  assert.deepEqual(recordingPlaybackParts([first, second], time(10), time(60)), [range(10, 25, first), range(25, 60, second)]);
});
