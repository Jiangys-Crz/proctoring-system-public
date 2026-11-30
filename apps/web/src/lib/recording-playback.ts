export type RecordingSegment = {
  id: string;
  channel: string;
  objectPath: string;
  startedAt: string;
  endedAt: string | null;
  estimated?: boolean;
};

export type RecordingPart = {
  start: number;
  end: number;
  segment?: RecordingSegment;
};

export function recordingPlaybackParts(segments: RecordingSegment[], windowStart: string, windowEnd: string): RecordingPart[] {
  const start = Date.parse(windowStart), end = Date.parse(windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const sorted = segments.map(segment => ({ segment, start: Date.parse(segment.startedAt) }))
    .filter(entry => Number.isFinite(entry.start)).sort((a, b) => a.start - b.start);
  const parts: RecordingPart[] = [];
  let cursor = start;
  for (const [index, entry] of sorted.entries()) {
    if (entry.start >= end) break;
    const partStart = Math.max(cursor, entry.start);
    const recordedEnd = Date.parse(entry.segment.endedAt || '');
    const partEnd = Math.min(end, Number.isFinite(recordedEnd) ? recordedEnd : sorted[index + 1]?.start ?? end);
    if (partEnd <= partStart) continue;
    if (cursor < partStart) parts.push({ start: cursor, end: partStart });
    parts.push({ start: partStart, end: partEnd, segment: entry.segment });
    cursor = partEnd;
  }
  if (cursor < end) parts.push({ start: cursor, end });
  return parts;
}
