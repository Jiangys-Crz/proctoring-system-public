import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

export type NativeRecordingClock = {
  streamId: string;
  segmentNumber: bigint;
  dtsNs: bigint;
  ntpNs: bigint;
};

// MediaMTX writes a v0 FullBox at moov/udta/mtxi. Fragment tfdt values
// are relative to each file, whereas the DTS here spans a recorder run.
const payloadSize = 44;
const boxLimit = 128;
class InvalidRecordingBox extends Error {}

export function nativeRecordingTimeMs(wallMs: number, anchorDtsNs: bigint, sampleDtsNs: bigint): number {
  if (!Number.isSafeInteger(wallMs) || !Number.isFinite(new Date(wallMs).getTime())) throw new RangeError('Invalid recording clock anchor');
  const delta = sampleDtsNs - anchorDtsNs;
  // Round only the difference. Absolute nanoseconds can exceed JS numeric precision.
  const offsetMs = (delta + (delta < 0n ? -500_000n : 500_000n)) / 1_000_000n;
  const target = Number(BigInt(wallMs) + offsetMs);
  if (!Number.isFinite(new Date(target).getTime())) throw new RangeError('Invalid recording timestamp');
  return target;
}

async function readAt(file: FileHandle, buffer: Buffer, position: number) {
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, position + filled);
    if (!bytesRead) throw new InvalidRecordingBox('Incomplete recording metadata');
    filled += bytesRead;
  }
}

export async function readNativeRecordingClock(filename: string): Promise<NativeRecordingClock | null> {
  let file: FileHandle | undefined;
  try {
    const handle = await open(/* turbopackIgnore: true */ filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    file = handle;
    const info = await handle.stat();
    if (!info.isFile() || !Number.isSafeInteger(info.size)) return null;
    const header = Buffer.alloc(8);
    let remaining = boxLimit;
    async function* boxes(from: number, end: number) {
      for (let pos = from; pos < end;) {
        if (--remaining < 0 || end - pos < 8) throw new InvalidRecordingBox('Invalid recording box');
        await readAt(handle, header, pos);
        let length = header.readUInt32BE(0);
        const type = header.toString('latin1', 4, 8);
        let body = pos + 8;
        if (length === 1) {
          if (end - body < 8) throw new InvalidRecordingBox('Invalid extended recording box');
          await readAt(handle, header, body);
          const extended = header.readBigUInt64BE();
          if (extended > BigInt(end - pos)) throw new InvalidRecordingBox('Invalid extended recording box length');
          length = Number(extended);
          body += 8;
        } else if (length === 0) {
          length = info.size - pos;
        }
        if (length < body - pos || length > end - pos) throw new InvalidRecordingBox('Invalid recording box size');
        yield { type, body, end: pos + length };
        pos += length;
      }
    }

    for await (const top of boxes(0, info.size)) {
      if (top.type !== 'moov') continue;
      let clock: NativeRecordingClock | null = null;
      for await (const child of boxes(top.body, top.end)) {
        if (child.type !== 'udta') continue;
        for await (const box of boxes(child.body, child.end)) {
          if (box.type !== 'mtxi') continue;
          if (clock || box.end - box.body !== payloadSize) return null;
          const payload = Buffer.alloc(payloadSize);
          await readAt(handle, payload, box.body);
          if (payload.readUInt32BE() !== 0 || payload.subarray(4, 20).every(byte => byte === 0)) return null;
          clock = { streamId: payload.toString('hex', 4, 20), segmentNumber: payload.readBigUInt64BE(20),
            dtsNs: payload.readBigInt64BE(28), ntpNs: payload.readBigInt64BE(36) };
        }
      }
      // MediaMTX always puts its initialization moov before any moof/mdat.
      // A legacy recording without the clock never needs its samples read.
      return clock;
    }
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof InvalidRecordingBox || code === 'ENOENT' || code === 'ELOOP') return null;
    throw error;
  } finally {
    await file?.close().catch(() => {});
  }
}
