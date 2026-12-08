import { prisma } from './db';
import { canUseContestLiveMedia, removeContestLiveConnections } from './contest-live-media';
import { contestLiveRotationDeadline, resolveContestLiveRotation } from './contest-live-rotation-state';
import { readContestLiveConfig, type ContestLiveSettings } from './contest-live-settings';

type Rotation = ContestLiveSettings['teamRotation'];
type ScheduledCheck = { timer: ReturnType<typeof setTimeout>; at: number };
const runtime = globalThis as typeof globalThis & { contestLiveRotationTimers?: Map<string, ScheduledCheck> };
const timers = runtime.contestLiveRotationTimers ??= new Map();

// A WebRTC reader can keep receiving packets after it stops polling the
// overlay. Revoke its actual upstream resource whenever the on-air team changes.
function scheduleCheck(examId: string, delay: number) {
  const existing = timers.get(examId);
  const at = Date.now() + delay;
  if (existing && existing.at <= at) return;
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    timers.delete(examId);
    void checkConnections(examId).catch(() => scheduleCheck(examId, 1_000));
  }, delay);
  timer.unref();
  timers.set(examId, { timer, at });
}

export function scheduleContestLiveRotationCleanup(examId: string, rotation: Rotation) {
  if (!rotation) return;
  const now = Date.now();
  scheduleCheck(examId, contestLiveRotationDeadline(rotation, now) - now);
}

async function checkConnections(examId: string) {
  const connections = await prisma.contestLiveConnection.findMany({ where: { examId } });
  if (!connections.length) return;
  const row = await prisma.contestLiveSettings.findUnique({ where: { examId }, select: {
    settings: true, obsKeyHash: true, exam: { select: { startAt: true, endAt: true } },
  } });
  if (!row) return;
  const config = readContestLiveConfig(row, row.exam);
  const settings = await resolveContestLiveRotation(examId, config.settings);
  const stale = connections.filter(connection => !canUseContestLiveMedia({ ...config, settings }, connection.access, connection.teamId, connection.channel));
  await removeContestLiveConnections(stale);
  if (connections.length > stale.length) scheduleContestLiveRotationCleanup(examId, settings.teamRotation);
}

export function resumeContestLiveRotationCleanup() {
  // Timers are process-local, while readers survive a Web service restart.
  void prisma.contestLiveConnection.groupBy({ by: ['examId'] }).then(groups => {
    for (const { examId } of groups) scheduleCheck(examId, 0);
  }).catch(() => setTimeout(resumeContestLiveRotationCleanup, 5_000).unref());
}
