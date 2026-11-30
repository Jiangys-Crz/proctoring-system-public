import assert from 'node:assert/strict';
import test from 'node:test';
import { makeOverlaySnapshot } from '../src/contest-live-overlay/adapter';
import { getAwardsEffects } from '../src/contest-live-overlay/utils/awards';
import type { ContestLiveStanding } from '../src/lib/contest-live-contract';
import {
  applyContestLiveMedals, contestLiveMedalsError, defaultContestLiveMedals,
  resolveContestLiveMedalQuotas, summarizeContestLiveMedals, type ContestLiveMedals,
} from '../src/lib/contest-live-medals';
import { contestLiveSceneSchema } from '../src/lib/contest-live-presets';
import {
  contestLiveSettingsPatchSchema, defaultContestLiveSettings, mergeContestLiveSettings, readContestLiveSettings, type ContestLiveResponse,
} from '../src/lib/contest-live-settings';

function row(
  teamId: string,
  rank: number | null,
  solved: number,
  options: { wrong?: number; pending?: number; score?: number; medal?: ContestLiveStanding['medal'] } = {},
): ContestLiveStanding {
  const wrong = options.wrong ?? 0;
  const pending = options.pending ?? 0;
  const score = options.score ?? solved * 100;
  return {
    teamId,
    rank,
    solved,
    score,
    penaltySeconds: solved * 600,
    medal: options.medal ?? null,
    cells: [{
      problemId: 'A',
      score: solved > 0 || wrong > 0 ? score : null,
      accepted: solved > 0,
      wrong,
      pending,
      seconds: 600,
      firstBlood: false,
    }],
  };
}

function medals(patch: Partial<ContestLiveMedals>): ContestLiveMedals {
  return { ...defaultContestLiveMedals, ...patch };
}

test('off mode preserves existing medals without overriding', () => {
  const standings = [row('a', 1, 3, { medal: 'Gold' }), row('b', 2, 2)];
  const result = applyContestLiveMedals(standings, 'icpc', defaultContestLiveMedals);
  assert.deepEqual(result.map(item => [item.teamId, item.medal]), [['a', 'Gold'], ['b', null]]);
});

test('manual count mode applies tie extension (同分顺延), excludes stars and zero-solved teams', () => {
  const standings = [
    row('star-top', null, 5),
    row('t1', 1, 4),
    row('t2', 2, 3),
    row('t3', 2, 3),
    row('star-mid', null, 3),
    row('t4', 4, 2),
    row('t5', 5, 2),
    row('t6', 5, 2),
    row('t7', 7, 1),
    row('t8', 8, 1),
    row('t9', 9, 1),
    row('z1', 10, 0, { wrong: 2 }),
    row('z2', 10, 0),
  ];
  const result = applyContestLiveMedals(standings, 'icpc', medals({ mode: 'count', gold: 2, silver: 2, bronze: 2 }));
  assert.deepEqual(
    result.map(item => [item.teamId, item.medal]),
    [
      ['star-top', null],
      ['t1', 'Gold'],
      ['t2', 'Gold'],
      ['t3', 'Gold'],     // tied on gold boundary -> Gold, and silver shifts down!
      ['star-mid', null],
      ['t4', 'Silver'],
      ['t5', 'Silver'],
      ['t6', 'Silver'],   // tied on silver boundary -> Silver, and bronze shifts down!
      ['t7', 'Bronze'],
      ['t8', 'Bronze'],
      ['t9', null],
      ['z1', null],
      ['z2', null],
    ],
  );
});

test('inside-tier ties consume quota without over-expanding and zero quotas skip the tier', () => {
  const standings = [
    row('t1', 1, 4),
    row('t2', 2, 3),
    row('t3', 2, 3),
    row('t4', 4, 2),
    row('t5', 5, 1),
  ];
  const insideTie = applyContestLiveMedals(standings, 'icpc', medals({ mode: 'count', gold: 3, silver: 1, bronze: 1 }));
  assert.deepEqual(insideTie.map(item => [item.teamId, item.medal]), [
    ['t1', 'Gold'], ['t2', 'Gold'], ['t3', 'Gold'], ['t4', 'Silver'], ['t5', 'Bronze'],
  ]);

  const noGold = applyContestLiveMedals(standings, 'icpc', medals({ mode: 'count', gold: 0, silver: 2, bronze: 1 }));
  assert.deepEqual(noGold.map(item => [item.teamId, item.medal]), [
    ['t1', 'Silver'], ['t2', 'Silver'], ['t3', 'Silver'], ['t4', 'Bronze'], ['t5', null],
  ]);
});

test('early live contest never awards zero-solved teams and beforeStart clears all medals', () => {
  const standings = [
    row('t1', 1, 1),
    row('t2', 1, 1),
    row('z1', 3, 0, { wrong: 1 }),
    row('z2', 3, 0),
    row('z3', 3, 0),
  ];
  const live = applyContestLiveMedals(standings, 'icpc', medals({ mode: 'count', gold: 5, silver: 10, bronze: 15 }));
  assert.deepEqual(live.map(item => [item.teamId, item.medal]), [
    ['t1', 'Gold'], ['t2', 'Gold'], ['z1', null], ['z2', null], ['z3', null],
  ]);

  const preStart = applyContestLiveMedals(standings, 'icpc', medals({ mode: 'count', gold: 5, silver: 10, bronze: 15 }), true);
  assert.deepEqual(preStart.map(item => item.medal), [null, null, null, null, null]);
});

test('ratio mode supports official, submitted, and solved bases with ceil/round/floor and exact decimal math', () => {
  const standings = [
    ...Array.from({ length: 10 }, (_, i) => row(`s${i + 1}`, i + 1, 1)),
    ...Array.from({ length: 5 }, (_, i) => row(`w${i + 1}`, 11, 0, { wrong: 1 })),
    ...Array.from({ length: 5 }, (_, i) => row(`n${i + 1}`, 11, 0)),
    ...Array.from({ length: 4 }, (_, i) => row(`star${i + 1}`, null, 2)),
  ];
  const officialCeil = resolveContestLiveMedalQuotas(
    standings, 'icpc', medals({ mode: 'ratio', goldPercent: 10, silverPercent: 20, bronzePercent: 30, ratioBase: 'official', rounding: 'ceil' }),
  );
  assert.equal(officialCeil.officialCount, 20);
  assert.equal(officialCeil.submittedCount, 15);
  assert.equal(officialCeil.solvedCount, 10);
  assert.deepEqual(officialCeil.quotas, { gold: 2, silver: 4, bronze: 6 });

  const submittedCeil = resolveContestLiveMedalQuotas(
    standings, 'icpc', medals({ mode: 'ratio', goldPercent: 10, silverPercent: 20, bronzePercent: 30, ratioBase: 'submitted', rounding: 'ceil' }),
  );
  assert.equal(submittedCeil.baseCount, 15);
  assert.deepEqual(submittedCeil.quotas, { gold: 2, silver: 3, bronze: 5 });

  const submittedFloor = resolveContestLiveMedalQuotas(
    standings, 'icpc', medals({ mode: 'ratio', goldPercent: 10, silverPercent: 20, bronzePercent: 30, ratioBase: 'submitted', rounding: 'floor' }),
  );
  assert.deepEqual(submittedFloor.quotas, { gold: 1, silver: 3, bronze: 4 });

  const solvedRound = resolveContestLiveMedalQuotas(
    standings, 'icpc', medals({ mode: 'ratio', goldPercent: 14, silverPercent: 25, bronzePercent: 0, ratioBase: 'solved', rounding: 'round' }),
  );
  assert.deepEqual(solvedRound.quotas, { gold: 1, silver: 3, bronze: 0 });

  // Floating-point precision: 29% of 100 must be 29, never 30 under ceil.
  const hundred = Array.from({ length: 100 }, (_, i) => row(`h${i + 1}`, i + 1, 1));
  const exact = resolveContestLiveMedalQuotas(
    hundred, 'icpc', medals({ mode: 'ratio', goldPercent: 29, silverPercent: 14, bronzePercent: 57, ratioBase: 'official', rounding: 'ceil' }),
  );
  assert.deepEqual(exact.quotas, { gold: 29, silver: 14, bronze: 57 });

  const summary = summarizeContestLiveMedals(
    standings, 'icpc', medals({ mode: 'ratio', goldPercent: 10, silverPercent: 20, bronzePercent: 30, ratioBase: 'official', rounding: 'ceil' }),
  );
  assert.deepEqual(summary.awarded, { gold: 2, silver: 4, bronze: 4 });
});

test('score contests award medals only to teams with positive score', () => {
  const standings = [
    row('a', 1, 0, { score: 250 }),
    row('b', 2, 0, { score: 100 }),
    row('c', 2, 0, { score: 100 }),
    row('d', 4, 0, { score: 0 }),
  ];
  const result = applyContestLiveMedals(standings, 'score', medals({ mode: 'count', gold: 1, silver: 1, bronze: 2 }));
  assert.deepEqual(result.map(item => [item.teamId, item.medal]), [
    ['a', 'Gold'], ['b', 'Silver'], ['c', 'Silver'], ['d', null],
  ]);
});

test('settings schema, legacy reads, validation, presets, and overlay snapshot awards wire together cleanly', () => {
  const legacy = readContestLiveSettings({ widgets: { queue: false } });
  assert.deepEqual(legacy.medals, defaultContestLiveMedals);

  const patch = contestLiveSettingsPatchSchema.parse({
    medals: { mode: 'ratio', goldPercent: 10, silverPercent: 20, bronzePercent: 30, ratioBase: 'submitted', rounding: 'ceil' },
  });
  const saved = readContestLiveSettings(JSON.parse(JSON.stringify(mergeContestLiveSettings(legacy, patch))));
  assert.equal(saved.medals.mode, 'ratio');
  assert.equal(saved.medals.ratioBase, 'submitted');
  assert.equal(contestLiveMedalsError(saved.medals), null);
  assert.notEqual(contestLiveMedalsError({ mode: 'ratio', goldPercent: 50, silverPercent: 30, bronzePercent: 25 }), null);

  const scene = contestLiveSceneSchema.strip().parse(legacy);
  assert.equal('medals' in scene, false);
  assert.deepEqual(mergeContestLiveSettings(saved, scene).medals, saved.medals);

  assert.equal(contestLiveSettingsPatchSchema.safeParse({ medals: { gold: -1 } }).success, false);
  assert.equal(contestLiveSettingsPatchSchema.safeParse({ medals: { gold: 1.5 } }).success, false);
  assert.equal(contestLiveSettingsPatchSchema.safeParse({ medals: { goldPercent: 101 } }).success, false);

  const standings = applyContestLiveMedals(
    [row('g1', 1, 3), row('s1', 2, 2), row('b1', 3, 1), row('u1', 4, 1)],
    'icpc',
    medals({ mode: 'count', gold: 1, silver: 1, bronze: 1 }),
  );
  const response: ContestLiveResponse = {
    settings: { ...defaultContestLiveSettings, medals: medals({ mode: 'count', gold: 1, silver: 1, bronze: 1 }), obsKeyActive: false },
    contest: {
      exam: {
        id: 'test', name: 'Test', source: 'hydro',
        startAt: '2026-11-27T12:30:00Z', endAt: '2026-11-27T14:30:00Z',
        beforeStart: false, freezeAt: '2026-11-27T14:00:00Z', frozen: false, scoring: 'icpc',
      },
      problems: [{ id: 'A', label: 'A', name: 'A', color: '#00ff00', maxScore: 100 }],
      teams: ['g1', 's1', 'b1', 'u1'].map(id => ({
        id, account: id, accounts: [id], candidateIds: [], name: id, organization: '', group: '', members: [], isOutOfContest: false,
        photoUrl: null, organizationLogoUrl: null, media: { screenUrl: null, cameraUrl: null },
      })),
      standings,
      submissions: [], timeline: [], statistics: [], updatedAt: null, sourceError: null,
    },
  };
  const snapshot = makeOverlaySnapshot(response);
  assert.deepEqual(snapshot.standings.awards, [
    { id: 'gold-medal', citation: 'Gold medal', teams: ['g1'] },
    { id: 'silver-medal', citation: 'Silver medal', teams: ['s1'] },
    { id: 'bronze-medal', citation: 'Bronze medal', teams: ['b1'] },
  ]);
  assert.deepEqual(getAwardsEffects([{ id: 'gold-medal' }]), ['gold']);
  assert.deepEqual(getAwardsEffects([{ id: 'silver-medal' }]), ['silver']);
  assert.deepEqual(getAwardsEffects([{ id: 'bronze-medal' }]), ['bronze']);
});
