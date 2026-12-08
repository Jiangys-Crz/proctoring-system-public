import type { ContestLiveTeam } from './contest-live-contract';
import { readSharedContestLiveRoster } from './contest-live-data';
import { readReadyContestLiveStreams, readContestLivePhotos } from './contest-live-media-sources';
import { CONTEST_LIVE_ROTATION_MS, selectContestLiveRotationTeam, selectContestLiveSlotSources } from './contest-live-rotation';
import type { ContestLiveSettings, ContestLiveTeamSlot } from './contest-live-settings';

type Rotation = NonNullable<ContestLiveSettings['teamRotation']>;
type Selection = { key: string; expiresAt: number; slot: Promise<ContestLiveTeamSlot | null> };
const runtime = globalThis as typeof globalThis & { contestLiveRotationSelections?: Map<string, Selection> };
const selections = runtime.contestLiveRotationSelections ??= new Map();

export function contestLiveRotationDeadline(rotation: Rotation, now: number) {
  const start = Date.parse(rotation.startedAt);
  return start + (Math.max(0, Math.floor((now - start) / CONTEST_LIVE_ROTATION_MS)) + 1) * CONTEST_LIVE_ROTATION_MS;
}

async function chooseSlot(examId: string, rotation: Rotation, now: number, roster?: ContestLiveTeam[]): Promise<ContestLiveTeamSlot | null> {
  const teams = roster ?? (await readSharedContestLiveRoster(examId))?.roster.teams;
  if (!teams?.length) return null;
  const { primary, secondary, showTaskStatus, showTimeLine } = rotation;
  const media = [primary, secondary];
  const [ready, photo] = await Promise.all([
    readReadyContestLiveStreams(examId, media.some(type => type === 'auto' || type === 'screen' || type === 'camera') ? teams : []),
    readContestLivePhotos(examId, media.includes('auto') || media.includes('photo') ? teams : []),
  ]);
  const sources = teams.map(team => ({
    id: team.id, screen: !!ready(team, 'DESKTOP_SCREEN'), camera: !!ready(team, 'DESKTOP_CAMERA'), photo: !!photo(team),
  }));
  const teamId = selectContestLiveRotationTeam(sources, rotation, now);
  const selected = sources.find(team => team.id === teamId);
  if (!selected) return null;
  return { teamId: selected.id, primary: primary === 'auto' ? selectContestLiveSlotSources(selected, rotation).primary ?? 'empty' : primary,
    secondary, showTaskStatus, showTimeLine };
}

export async function resolveContestLiveRotation(examId: string, settings: ContestLiveSettings, teams?: ContestLiveTeam[]): Promise<ContestLiveSettings> {
  const rotation = settings.teamRotation;
  if (!rotation || settings.teamMode !== 'single') return settings;
  const now = Date.now();
  const key = JSON.stringify(rotation);
  let selection = selections.get(examId);
  if (!selection || selection.key !== key || selection.expiresAt <= now) {
    // Pin the selection for a complete turn. New cameras and photos join at
    // the next boundary, and concurrent viewers share a single readiness scan.
    for (const [id, item] of selections) if (item.expiresAt <= now) selections.delete(id);
    const slot = chooseSlot(examId, rotation, now, teams);
    selection = { key, expiresAt: contestLiveRotationDeadline(rotation, now), slot };
    selections.set(examId, selection);
    void slot.catch(() => { if (selections.get(examId)?.slot === slot) selections.delete(examId); });
  }
  const slot = await selection.slot;
  return { ...settings, teamSlots: slot ? [slot] : [], selectedTeamIds: slot ? [slot.teamId] : [] };
}
