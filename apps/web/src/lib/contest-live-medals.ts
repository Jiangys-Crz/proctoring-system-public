import { z } from 'zod';
import type { ContestLiveStanding } from './contest-live-contract';

export type ContestLiveMedal = 'Gold' | 'Silver' | 'Bronze';

export const contestLiveMedalSchema = z.object({
  mode: z.enum(['off', 'count', 'ratio']),
  gold: z.number().int().min(0).max(10_000),
  silver: z.number().int().min(0).max(10_000),
  bronze: z.number().int().min(0).max(10_000),
  goldPercent: z.number().min(0).max(100),
  silverPercent: z.number().min(0).max(100),
  bronzePercent: z.number().min(0).max(100),
  ratioBase: z.enum(['official', 'submitted', 'solved']),
  rounding: z.enum(['ceil', 'round', 'floor']),
}).strict();

export const contestLiveMedalPatchSchema = contestLiveMedalSchema.partial().strict();

export type ContestLiveMedals = z.infer<typeof contestLiveMedalSchema>;
export type ContestLiveMedalsPatch = z.infer<typeof contestLiveMedalPatchSchema>;

export const defaultContestLiveMedals: ContestLiveMedals = {
  mode: 'off',
  gold: 0,
  silver: 0,
  bronze: 0,
  goldPercent: 10,
  silverPercent: 20,
  bronzePercent: 30,
  ratioBase: 'official',
  rounding: 'ceil',
};

export function contestLiveMedalsError(
  medals: Pick<ContestLiveMedals, 'mode' | 'goldPercent' | 'silverPercent' | 'bronzePercent'>,
) {
  if (medals.mode === 'ratio' && medals.goldPercent + medals.silverPercent + medals.bronzePercent > 100 + 1e-9) {
    return '金、银、铜牌比例之和不能超过 100%';
  }
  return null;
}

function hasStandingProgress(row: Pick<ContestLiveStanding, 'solved' | 'score'>, scoring: 'icpc' | 'score') {
  return scoring === 'icpc' ? row.solved > 0 : row.score > 0;
}

function hasStandingSubmission(row: Pick<ContestLiveStanding, 'solved' | 'score' | 'cells'>, scoring: 'icpc' | 'score') {
  return hasStandingProgress(row, scoring)
    || row.cells.some(cell => cell.accepted || cell.wrong > 0 || cell.pending > 0 || cell.score !== null);
}

function ratioQuota(baseCount: number, percent: number, rounding: ContestLiveMedals['rounding']) {
  if (baseCount <= 0 || percent <= 0) return 0;
  const raw = Number(((baseCount * percent) / 100).toPrecision(12));
  if (rounding === 'floor') return Math.floor(raw);
  if (rounding === 'round') return Math.round(raw);
  return Math.ceil(raw);
}

export function resolveContestLiveMedalQuotas(
  standings: readonly Pick<ContestLiveStanding, 'rank' | 'solved' | 'score' | 'cells'>[],
  scoring: 'icpc' | 'score',
  medals: ContestLiveMedals,
) {
  const official = standings.filter(row => row.rank !== null && row.rank > 0);
  const officialCount = official.length;
  const submittedCount = official.filter(row => hasStandingSubmission(row, scoring)).length;
  const solvedCount = official.filter(row => hasStandingProgress(row, scoring)).length;
  const baseCount = medals.ratioBase === 'submitted' ? submittedCount
    : medals.ratioBase === 'solved' ? solvedCount
    : officialCount;
  const quotas = medals.mode === 'count'
    ? { gold: medals.gold, silver: medals.silver, bronze: medals.bronze }
    : medals.mode === 'ratio'
      ? {
          gold: ratioQuota(baseCount, medals.goldPercent, medals.rounding),
          silver: ratioQuota(baseCount, medals.silverPercent, medals.rounding),
          bronze: ratioQuota(baseCount, medals.bronzePercent, medals.rounding),
        }
      : { gold: 0, silver: 0, bronze: 0 };
  return { officialCount, submittedCount, solvedCount, baseCount, quotas };
}

export function applyContestLiveMedals<T extends ContestLiveStanding>(
  standings: readonly T[],
  scoring: 'icpc' | 'score',
  medals: ContestLiveMedals,
  beforeStart = false,
): T[] {
  if (medals.mode === 'off') return [...standings];
  if (beforeStart) return standings.map(row => (row.medal === null ? row : { ...row, medal: null }));
  const { quotas } = resolveContestLiveMedalQuotas(standings, scoring, medals);
  const eligible = standings
    .filter(row => row.rank !== null && row.rank > 0 && hasStandingProgress(row, scoring))
    .sort((a, b) => a.rank! - b.rank!);
  const assigned = new Map<string, ContestLiveMedal>();
  const tiers: Array<readonly [ContestLiveMedal, number]> = [
    ['Gold', quotas.gold],
    ['Silver', quotas.silver],
    ['Bronze', quotas.bronze],
  ];
  let cursor = 0;
  for (const [medal, quota] of tiers) {
    if (quota <= 0 || cursor >= eligible.length) continue;
    const cutoffIndex = Math.min(cursor + quota, eligible.length) - 1;
    const cutoffRank = eligible[cutoffIndex].rank;
    let end = cutoffIndex + 1;
    while (end < eligible.length && eligible[end].rank === cutoffRank) end += 1;
    for (let i = cursor; i < end; i++) {
      assigned.set(eligible[i].teamId, medal);
    }
    cursor = end;
  }
  return standings.map(row => {
    const medal = assigned.get(row.teamId) ?? null;
    return row.medal === medal ? row : { ...row, medal };
  });
}

export function summarizeContestLiveMedals(
  standings: readonly ContestLiveStanding[],
  scoring: 'icpc' | 'score',
  medals: ContestLiveMedals,
  beforeStart = false,
) {
  const resolved = resolveContestLiveMedalQuotas(standings, scoring, medals);
  const applied = applyContestLiveMedals(standings, scoring, medals, beforeStart);
  const awarded = { gold: 0, silver: 0, bronze: 0 };
  for (const row of applied) {
    if (row.medal === 'Gold') awarded.gold += 1;
    else if (row.medal === 'Silver') awarded.silver += 1;
    else if (row.medal === 'Bronze') awarded.bronze += 1;
  }
  return { ...resolved, awarded };
}
