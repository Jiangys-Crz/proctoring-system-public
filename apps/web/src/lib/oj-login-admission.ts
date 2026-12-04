import { createRequestAdmission } from './request-admission';
import type { ClientSession } from '@prisma/client';
import { prisma } from './db';
import type { loginHydroBrowser } from './hydro-browser';
import type { loginNovaJudge } from './novajudge';

type LoginProof = Awaited<ReturnType<typeof loginHydroBrowser> | ReturnType<typeof loginNovaJudge>>;
type Attempt = {
  id: string;
  controller: AbortController;
  waiters: number;
  task: Promise<LoginProof>;
  settled: boolean;
  successful: boolean;
  expiresAt: number;
};
type AccountAttempts = { active: Attempt; retired: Map<string, number> };
const state = globalThis as typeof globalThis & {
  ojLoginAdmission?: ReturnType<typeof createRequestAdmission>;
  ojLoginAttempts?: Map<string, AccountAttempts>;
};
export const acquireOjLoginSlot = state.ojLoginAdmission ??= createRequestAdmission(4, 128, 30_000);
const attempts = state.ojLoginAttempts ??= new Map<string, AccountAttempts>();
const replayMs = 120_000;
const maxAccounts = 1024;

export class OjLoginAttemptError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export async function latestOjLoginRetryId(session: Pick<ClientSession, 'id' | 'candidateId' | 'examId'>) {
  const ticket = await prisma.oJLoginTicket.findFirst({ where: { sessionId: session.id, examId: session.examId, candidateId: session.candidateId, status: 'ISSUED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
  return ticket?.id ?? null;
}

/** An account accepts one mutating login at a time. A canceled HTTP client
 * can leave, but an already-sent OJ login must settle before another starts. */
export async function awaitOjLoginProof(account: string, id: string, signal: AbortSignal,
  perform: (queueSignal: AbortSignal) => Promise<LoginProof>, replay = true) {
  if (signal.aborted) throw new OjLoginAttemptError('请求已取消，请重试', 408);
  const now = Date.now();
  for (const [key, entry] of attempts) {
    if (entry.active.settled && entry.active.expiresAt <= now) attempts.delete(key);
  }
  let entry = attempts.get(account);
  let attempt = entry?.active;
  if (attempt && !attempt.settled && (attempt.id !== id || attempt.controller.signal.aborted)) {
    throw new OjLoginAttemptError('该账号的上一次平台登录正在结束，请稍后重试');
  }
  if ((entry?.retired.get(id) ?? 0) > now) throw new OjLoginAttemptError('该登录请求已被更新的请求替换');
  if (!attempt || (attempt.settled && (attempt.id !== id || !replay || !attempt.successful))) {
    if (!entry && attempts.size >= maxAccounts) {
      const completed = [...attempts].find(([, value]) => value.active.settled);
      if (!completed) throw new OjLoginAttemptError('登录服务繁忙，请稍后重试', 503);
      attempts.delete(completed[0]);
    }
    const retired = entry?.retired ?? new Map<string, number>();
    for (const [key, expiry] of retired) if (expiry <= now) retired.delete(key);
    if (attempt && attempt.id !== id) retired.set(attempt.id, now + replayMs);
    while (retired.size > 8) retired.delete(retired.keys().next().value!);
    const controller = new AbortController();
    const next: Attempt = {
      id, controller, waiters: 0, settled: false, successful: false, expiresAt: 0,
      task: Promise.resolve().then(() => perform(controller.signal)).then(proof => {
        next.successful = true;
        return proof;
      }).finally(() => { next.expiresAt = Date.now() + replayMs; next.settled = true; }),
    };
    entry = { active: next, retired };
    attempts.delete(account);
    attempts.set(account, entry);
    attempt = next;
  }
  const active = attempt;
  active.waiters++;
  try {
    const proof = await new Promise<LoginProof>((resolve, reject) => {
      const cancel = () => reject(new OjLoginAttemptError('请求已取消，请重试', 408));
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      void active.task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
    return { proof, isCurrent: () => attempts.get(account)?.active === active };
  } finally {
    active.waiters--;
    if (!active.settled && !active.waiters) active.controller.abort();
  }
}
