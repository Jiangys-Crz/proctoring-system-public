type Signal = 'camera' | 'connection' | 'switch' | 'manual';
export type MobileAlert = {
  type: 'MOBILE_CAMERA_LOST' | 'SCREEN_SWITCH';
  severity: number;
  eventId: string;
  occurredAt: string;
  message: string;
};
type Entry = { event: MobileAlert; retryAt: number; failures: number; sending: boolean };

// One queue per origin and session. A token rotation can retry the same events.
export class MobileAlertDelivery {
  private readonly pending = new Map<string, Entry>();
  private readonly cooldowns = new Map<Signal, number>();
  private readonly active = new Map<Signal, { healthySince?: number; lastHealthy?: number }>();
  private resumeAfter = 0;

  record(signal: Signal, message: string, now = Date.now()) {
    if (signal === 'camera' || signal === 'connection') {
      const prior = this.active.get(signal);
      this.active.set(signal, {});
      if (prior) return;
    } else {
      if ((this.cooldowns.get(signal) ?? 0) > now) return;
      this.cooldowns.set(signal, now + 300_000);
    }
    const eventId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const event: MobileAlert = { eventId, occurredAt: new Date(now).toISOString(),
      type: signal === 'switch' ? 'SCREEN_SWITCH' : 'MOBILE_CAMERA_LOST', severity: 4, message };
    this.pending.set(eventId, { event, retryAt: 0, failures: 0, sending: false });
    return eventId;
  }

  // A single successful reconnect or a long sampling gap cannot rearm a flapping camera.
  observe(signal: 'camera' | 'connection', healthy: boolean, now = Date.now()) {
    const entry = this.active.get(signal);
    if (!entry) return;
    if (!healthy) { this.active.set(signal, {}); return; }
    if (entry.lastHealthy === undefined || now < entry.lastHealthy || now - entry.lastHealthy > 15_000) entry.healthySince = now;
    entry.lastHealthy = now;
    if (now - (entry.healthySince ?? now) >= 10_000) this.active.delete(signal);
  }

  async send(id: string, deliver: (event: MobileAlert) => Promise<void>, now = Date.now(), resume = false) {
    const entry = this.pending.get(id);
    if (!entry || entry.sending || (!resume && entry.retryAt > now)) return false;
    entry.sending = true;
    try {
      await deliver(entry.event);
      this.pending.delete(id);
      return true;
    } catch {
      entry.failures = Math.min(entry.failures + 1, 6);
      const delay = Math.min(300_000, 15_000 * 2 ** (entry.failures - 1));
      entry.retryAt = Date.now() + Math.round(delay * (0.8 + 0.2 * Math.random()));
      return false;
    } finally { entry.sending = false; }
  }

  async flush(deliver: (event: MobileAlert) => Promise<void>, reconnected = false) {
    const now = Date.now();
    const resume = reconnected && now >= this.resumeAfter;
    if (resume) this.resumeAfter = now + 15_000;
    const sends: Promise<boolean>[] = [];
    for (const [id, entry] of this.pending) {
      if (entry.sending || (!resume && entry.retryAt > now)) continue;
      sends.push(this.send(id, deliver, now, resume));
      if (sends.length === 2) break;
    }
    await Promise.all(sends);
  }
}
