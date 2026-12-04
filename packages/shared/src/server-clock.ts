const contestDateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function formatContestDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : contestDateFormat.format(date);
}

/** Advance the last server timestamp using elapsed time on this device. */
export class ServerClock {
  private sample?: { serverAt: number; observedAt: number; lastRead: number };

  synchronizeClock(timestamp: unknown) {
    const serverAt = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp;
    const previous = this.sample;
    if (typeof serverAt !== 'number' || !Number.isSafeInteger(serverAt) || serverAt <= 0 || (previous && serverAt <= previous.serverAt)) return;
    this.sample = { serverAt, observedAt: performance.now(), lastRead: previous?.lastRead ?? serverAt };
  }

  now() {
    const sample = this.sample;
    if (!sample) return Number.NaN;
    const elapsed = Math.max(0, performance.now() - sample.observedAt);
    sample.lastRead = Math.max(sample.lastRead, sample.serverAt + elapsed);
    return sample.lastRead;
  }
}
