import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from './db';

export function requestRateBucketId(scope: string, windowMs: number, now: number) {
  return createHash('sha256').update(`${scope}:${Math.floor(now / windowMs)}`).digest('hex');
}

export async function incrementRequestRateBucket(id: string, expiresAt: Date, increment = 1,
  client: Pick<Prisma.TransactionClient, 'requestRateBucket'> = prisma) {
  const where = { id };
  const data = { count: { increment } };
  const select = { count: true } as const;
  try {
    const bucket = await client.requestRateBucket.upsert({ where,
      create: { id, count: increment, expiresAt }, update: data, select });
    return bucket.count;
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2002') throw error;
    return (await client.requestRateBucket.update({ where, data, select })).count;
  }
}
