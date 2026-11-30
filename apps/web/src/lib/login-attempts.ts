import { consumeRateLimit, UploadSecurityError } from './upload-security';
import { prisma } from './db';
import { incrementRequestRateBucket, requestRateBucketId } from './request-rate-bucket';

const loginLimits = { 'administrator-login:global': 300, 'pairing:initial:global': 6000 } as const;
const windowMs = 60_000;
const batchSize = 32;
type RateWaiter = { resolve: (allowed: boolean) => void; reject: (error: unknown) => void };
type LoginRateBatch = { pending: RateWaiter[]; expiresAt: Date; limit: number };
const state = globalThis as typeof globalThis & { loginRateBatches?: Map<string, LoginRateBatch> };
const batches = state.loginRateBatches ??= new Map<string, LoginRateBatch>();

async function chargeLoginRateBatch(id: string, expiresAt: Date, size: number) {
  for (let retry = 0; ; retry++) {
    try {
      return await prisma.$transaction(tx => incrementRequestRateBucket(id, expiresAt, size, tx), { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      // Only retry a transaction the server definitively rolled back.
      if (retry >= 2 || !error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2034') throw error;
    }
  }
}

async function flushLoginRateBatch(id: string, batch: LoginRateBatch) {
  // Initial pairing and administrator login admission cap concurrent HTTP
  // callers. Keep each DB increment small while draining the given minute.
  while (batch.pending.length) {
    const waiters = batch.pending.splice(0, batchSize);
    try {
      const end = await chargeLoginRateBatch(id, batch.expiresAt, waiters.length);
      const first = end - waiters.length + 1;
      waiters.forEach((waiter, offset) => {
        // The committed row lock gives this batch exactly the allocated range,
        // even when a different process increments the same bucket.
        waiter.resolve(first + offset <= batch.limit);
      });
    } catch (error) {
      waiters.forEach(waiter => waiter.reject(error));
    }
  }
  batches.delete(id);
}

export async function consumeGlobalLoginAttempt(scope: keyof typeof loginLimits) {
  const now = Date.now();
  const id = requestRateBucketId(scope, windowMs, now);
  let batch = batches.get(id);
  if (!batch) {
    batch = { pending: [], expiresAt: new Date(now + windowMs * 2), limit: loginLimits[scope] };
    batches.set(id, batch);
    const scheduled = batch;
    setTimeout(() => void flushLoginRateBatch(id, scheduled), 2);
  }
  const pending = batch.pending;
  const allowed = await new Promise<boolean>((resolve, reject) => { pending.push({ resolve, reject }); });
  // Each route bundle creates the same error class its handler recognizes.
  if (!allowed) throw new UploadSecurityError('操作过于频繁，请稍后再试', 429);
}

/** All administrator login routes share limits, including the legacy alias. */
export async function consumeAdministratorLoginAttempt(account: string) {
  await consumeGlobalLoginAttempt('administrator-login:global');
  const normalized = account.trim().normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  await consumeRateLimit(`administrator-login:${normalized}`, 20, 15 * 60_000);
}

export async function consumeAdministratorPasswordAttempt(userId: string) {
  // Username, email and number ID all resolve to this same persistent budget.
  await consumeRateLimit(`administrator-password:${userId}`, 20, 15 * 60_000);
}

export async function consumeCandidatePasswordAttempt(candidateIds: string[]) {
  // Charge existing identities only; arbitrary exam numbers cannot create an
  // unbounded set of database buckets. Pair-code/name rotation grants no reset.
  for (const id of [...new Set(candidateIds)].sort()) {
    await consumeRateLimit(`candidate-password:${id}`, 30, 15 * 60_000);
  }
}
