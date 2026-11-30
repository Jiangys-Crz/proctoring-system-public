import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { MonitorAlertState } from './monitor-alert-state';
import { withSessionWrite } from './session-write';
import { ACTIVE_CLIENT_SESSION_STATUSES } from './session-revocation';
import { effectiveEnd } from './contest-rules';
import { healthSessionIds, HEALTH_SCAN_PAGE_SIZE, nextHealthDeadline } from './session-health-scan';
import { reconcileTerminalSessionMedia, stopTerminalSessionMedia } from './session-media-lifecycle';

const OFFLINE_GRACE_MS = 20_000;
const HEALTH_CHECK_INTERVAL_MS = 5_000;
const healthSessionInclude = {
  candidate: { select: { startedAt: true, status: true, rooms: { select: { room: { select: { examId: true, requireSecondCamera: true } } } } } },
  exam: { select: { startAt: true, latestStartAt: true, endAt: true, durationMinutes: true, contestRule: true, flexible: true, requireMiniProgram: true } },
} satisfies Prisma.ClientSessionInclude;
const healthWorker = globalThis as typeof globalThis & {
  sessionHealthTimer?: ReturnType<typeof setTimeout>;
  sessionHealthBusy?: boolean;
  sessionHealthCheck?: () => Promise<number>;
  sessionHealthChecks?: Map<string, Promise<number>>;
};
const healthChecks = healthWorker.sessionHealthChecks ??= new Map<string, Promise<number>>();

async function* healthCandidates(examId: string | undefined, now: Date) {
  let afterId: string | undefined;
  for (;;) {
    const ids = await healthSessionIds(examId, now, afterId);
    for (const { id } of ids) yield id;
    if (ids.length < HEALTH_SCAN_PAGE_SIZE) return;
    afterId = ids[ids.length - 1].id;
  }
}

export function staleHeartbeatSides(
  session: {
    lastDesktopSeenAt: Date | null;
    lastMiniProgramSeenAt: Date | null;
    approvedAt: Date | null;
    createdAt?: Date;
  },
  requireSecondCamera: boolean,
  cutoff: Date
) {
  const desktopReference = session.lastDesktopSeenAt || session.approvedAt || session.createdAt;
  const mobileReference = session.lastMiniProgramSeenAt || session.approvedAt || session.createdAt;
  return {
    desktop: Boolean(desktopReference && desktopReference < cutoff),
    secondCamera: requireSecondCamera && Boolean(mobileReference && mobileReference < cutoff)
  };
}

async function checkStaleSessionsOffline(examId?: string) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - OFFLINE_GRACE_MS);
  let alertsCreated = 0;
  const ended: string[] = [];
  try {
    for await (const sessionId of healthCandidates(examId, now)) {
      // The scan supplies transition candidates. The database lock protects
      // the only full read, which rechecks clocks, room settings and status.
      const transition = await withSessionWrite(sessionId, async (tx) => {
        const session = await tx.clientSession.findUnique({
          where: { id: sessionId },
          include: healthSessionInclude,
        });
        if (!session || session.isHistoricalCopy || session.status === 'FINISHED' || session.revokedAt) return 0;
        if (effectiveEnd(session.exam, session.candidate.startedAt || session.startedAt) <= now) {
          await tx.clientSession.updateMany({ where: { id: session.id }, data: { status: 'FINISHED', endedAt: session.endedAt || now, lockdown: false, lockdownReason: null } });
          await tx.candidate.updateMany({ where: { id: session.candidateId }, data: { status: 'FINISHED' } });
          return session.id;
        }
        let createdCount = 0;
        const monitorState = new MonitorAlertState(session.monitoringAlertState);
        const room = session.candidate.rooms.find(({ room }) => room.examId === session.examId)?.room;
        const requireSecondCamera = room?.requireSecondCamera ?? session.exam.requireMiniProgram;
        const stale = staleHeartbeatSides(session, requireSecondCamera, cutoff);
        const desktopWentOffline = stale.desktop && !session.desktopOfflineAt;
        const phoneWentOffline = stale.secondCamera && !session.miniProgramOfflineAt;

        if (desktopWentOffline || phoneWentOffline) {
          const status = stale.desktop ? 'OFFLINE' : session.candidate.status === 'ONLINE_NORMAL' ? 'ONLINE_ABNORMAL' : session.candidate.status;
          await tx.candidate.updateMany({ where: { id: session.candidateId }, data: { status, abnormal: true } });
        }
        if (desktopWentOffline) {
          const result = await monitorState.report(tx, {
            examId: session.examId, candidateId: session.candidateId, sessionId: session.id,
            type: 'CLIENT_OFFLINE', severity: 4, message: '客户端掉线'
          }, { now });
          if (result.created) createdCount += 1;
        }
        if (phoneWentOffline) {
          const result = await monitorState.report(tx, {
            examId: session.examId, candidateId: session.candidateId, sessionId: session.id,
            type: 'SECOND_CAMERA_OFFLINE', severity: 4, message: '第二机位掉线'
          }, { now });
          if (result.created) createdCount += 1;
        }
        const clearPhoneOffline = !requireSecondCamera && Boolean(session.miniProgramOfflineAt);
        if (desktopWentOffline || phoneWentOffline || clearPhoneOffline || monitorState.changed) {
          await tx.clientSession.updateMany({ where: { id: session.id }, data: {
            ...(desktopWentOffline ? { desktopOfflineAt: now, status: 'OFFLINE' as const } : {}),
            ...(phoneWentOffline || clearPhoneOffline ? { miniProgramOfflineAt: phoneWentOffline ? now : null } : {}),
            ...(monitorState.changed ? { monitoringAlertState: monitorState.toJson() } : {}),
          } });
        }
        return createdCount;
      });
      if (typeof transition === 'string') ended.push(transition);
      else alertsCreated += transition;
    }
  } finally {
    if (ended.length) await stopTerminalSessionMedia(ended);
  }

  return alertsCreated;
}

export async function markStaleSessionsOffline(examId?: string) {
  // Admin polling and the background worker must not start concurrent scans of
  // the same exam. A global scan also covers all exam-specific requests.
  const key = examId || '*';
  const running = healthChecks.get('*') || healthChecks.get(key);
  if (running) return running;
  // If an all-exam worker starts after scoped scans, let those finish before
  // reading fresh state. New scoped callers join this global scan below.
  const check = !examId && healthChecks.size
    ? Promise.allSettled([...healthChecks.values()]).then(() => checkStaleSessionsOffline())
    : checkStaleSessionsOffline(examId);
  healthChecks.set(key, check);
  try { return await check; }
  finally { if (healthChecks.get(key) === check) healthChecks.delete(key); }
}

export function startSessionHealthWorker(check?: () => Promise<number>) {
  healthWorker.sessionHealthCheck = check ?? (() => markStaleSessionsOffline());
  if (healthWorker.sessionHealthTimer || healthWorker.sessionHealthBusy) return;
  const run = async () => {
    if (healthWorker.sessionHealthBusy) return;
    healthWorker.sessionHealthBusy = true;
    let delay = HEALTH_CHECK_INTERVAL_MS;
    try {
      // Media service retries must not keep a later exam deadline from running.
      if (standardWorker) void retryMedia();
      await healthWorker.sessionHealthCheck?.();
      if (standardWorker) {
        const deadline = await nextHealthDeadline();
        if (deadline) delay = Math.max(250, Math.min(delay, deadline.getTime() - Date.now()));
      }
    } catch (error) {
      console.error('Session health check failed', error);
    } finally {
      healthWorker.sessionHealthBusy = false;
      healthWorker.sessionHealthTimer = setTimeout(run, delay);
      healthWorker.sessionHealthTimer.unref?.();
    }
  };
  const standardWorker = !check;
  let checkingMedia = false;
  async function retryMedia() {
    if (checkingMedia) return;
    checkingMedia = true;
    try { await reconcileTerminalSessionMedia(); }
    catch (error) { console.error('Session monitoring reconciliation failed', error); }
    finally { checkingMedia = false; }
  }
  void run();
}

/**
 * 考试截止时间已过时，将本场考试所有仍在进行/等待/离线中的会话与考生
 * 自动置为 FINISHED（已结束），避免考试结束后仍显示"考试中"。
 * 返回被更新的会话数与考生数。
 */
export async function finalizeEndedExam(exam: { id: string; endAt: Date }) {
  const now = new Date();
  if (exam.endAt > now) return { sessions: 0, candidates: 0 };
  const { sessions, candidates, ids } = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${exam.id} FOR UPDATE`;
    const current = await tx.exam.findUnique({ where: { id: exam.id }, select: { endAt: true } });
    if (!current || current.endAt > now) return { sessions: { count: 0 }, candidates: { count: 0 }, ids: [] };
    const where = { examId: exam.id, status: { in: [...ACTIVE_CLIENT_SESSION_STATUSES] } };
    const ids = (await tx.clientSession.findMany({ where, select: { id: true } })).map(row => row.id);
    const sessions = await tx.clientSession.updateMany({
      where: { ...where, id: { in: ids } }, data: { status: 'FINISHED', endedAt: now, lockdown: false, lockdownReason: null }
    });
    const candidates = await tx.candidate.updateMany({
      where: { examId: exam.id, status: { in: ['REQUESTING', 'APPROVED', 'ONLINE_NORMAL', 'ONLINE_ABNORMAL', 'OFFLINE'] } },
      data: { status: 'FINISHED' }
    });
    return { sessions, candidates, ids };
  });
  await stopTerminalSessionMedia(ids);
  return { sessions: sessions.count, candidates: candidates.count };
}
