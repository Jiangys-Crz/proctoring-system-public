import assert from 'node:assert/strict';
import test from 'node:test';
import { selectContestLiveRotationTeam, selectContestLiveSlotSources } from '../src/lib/contest-live-rotation';

const start = Date.parse('2026-12-08T09:02:34Z');
const empty = { screen: false, camera: false, photo: false };
const screens = { startedAt: new Date(start).toISOString(), primary: 'screen', secondary: 'empty' } as const;

test('rotation skips unavailable teams, follows a stable ten-second schedule and wraps', () => {
  const teams = [
    { ...empty, id: 'd', screen: true },
    { ...empty, id: 'a', photo: true },
    { ...empty, id: 'c', screen: true, camera: true },
    { ...empty, id: 'b', screen: true },
  ];
  const selected = (ms: number) => selectContestLiveRotationTeam(teams, screens, start + ms);
  assert.deepEqual([-1, 0, 9999, 10000, 19999, 20000, 30000].map(selected), ['b', 'b', 'b', 'c', 'c', 'd', 'b']);
  assert.equal(selectContestLiveRotationTeam([...teams].reverse(), screens, start + 10000), 'c');
  assert.equal(selectContestLiveRotationTeam(teams.filter(t => t.id !== 'c'), screens, start + 10000), 'd');
  assert.equal(selectContestLiveRotationTeam(teams, { ...screens, primary: 'photo' }, start + 3600000), 'a');
  assert.equal(selectContestLiveRotationTeam([teams[0]], { ...screens, primary: 'camera' }, start), null);
  assert.equal(selectContestLiveRotationTeam(teams, { ...screens, primary: 'empty' }, start), null);
  assert.equal(selectContestLiveRotationTeam([], screens, start), null);
});

test('explicit primary and auxiliary media keep their positions without substitution', () => {
  const available = { screen: false, camera: true, photo: true };
  assert.deepEqual(selectContestLiveSlotSources(available, { primary: 'screen', secondary: 'photo' }), {
    primary: null, secondary: 'photo',
  });
  assert.deepEqual(selectContestLiveSlotSources(available, { primary: 'photo', secondary: 'camera' }), {
    primary: 'photo', secondary: 'camera',
  });
  assert.equal(selectContestLiveRotationTeam([{ ...available, id: 'secondary-only' }], {
    ...screens, primary: 'empty', secondary: 'camera',
  }, start), 'secondary-only');
});

test('automatic primary uses screen, camera, then photo and never repeats an auxiliary source', () => {
  const slot = { primary: 'auto', secondary: 'camera' } as const;
  assert.deepEqual(selectContestLiveSlotSources({ screen: true, camera: true, photo: true }, slot), {
    primary: 'screen', secondary: 'camera',
  });
  assert.deepEqual(selectContestLiveSlotSources({ screen: false, camera: true, photo: true }, slot), {
    primary: 'camera', secondary: null,
  });
  assert.deepEqual(selectContestLiveSlotSources({ ...empty, photo: true }, slot), {
    primary: 'photo', secondary: null,
  });
});
