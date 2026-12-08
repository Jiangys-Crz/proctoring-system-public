import type { ContestLiveSettings, ContestLiveTeamSlot } from './contest-live-settings';

export const CONTEST_LIVE_ROTATION_MS = 10_000;
const mediaSources = ['screen', 'camera', 'photo'] as const;
type Source = typeof mediaSources[number];
type Availability = Record<Source, boolean>;
type Presentation = Pick<ContestLiveTeamSlot, 'primary' | 'secondary'>;

/** Both the director's eligibility check and the overlay resolve the same two slots. */
export function selectContestLiveSlotSources(available: Availability, slot: Presentation) {
  function resolve(source: Presentation['primary']): Source | null {
    if (source === 'empty') return null;
    if (source === 'auto') return mediaSources.find(kind => available[kind]) ?? null;
    return available[source] ? source : null;
  }
  const primary = resolve(slot.primary);
  const secondary = resolve(slot.secondary);
  return { primary, secondary: secondary === primary ? null : secondary };
}

export function selectContestLiveRotationTeam(
  teams: readonly (Availability & { id: string })[],
  rotation: NonNullable<ContestLiveSettings['teamRotation']>,
  nowMs: number,
): string | null {
  const eligible = teams.filter(team => {
    const { primary, secondary } = selectContestLiveSlotSources(team, rotation);
    return primary || secondary;
  }).map(team => team.id).sort();
  if (!eligible.length) return null;
  // Use a stable roster order independent of ranking updates and query ordering.
  const elapsed = Math.max(0, nowMs - Date.parse(rotation.startedAt));
  return eligible[Math.floor(elapsed / CONTEST_LIVE_ROTATION_MS) % eligible.length];
}
