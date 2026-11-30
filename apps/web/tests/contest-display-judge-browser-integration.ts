import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { defaultContestDisplaySettings, type ContestDisplayResponse } from '../src/lib/contest-display-contract';

const base = new URL(process.env.CONTEST_LIVE_QA_BASE || 'http://127.0.0.1:4079');
assert.ok(['127.0.0.1', 'localhost'].includes(base.hostname));
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

try {
  await page.addInitScript({ content: `
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.fixtureDisplayFeed = this;
      }
      close() {}
    };
  ` });
  const now = Date.now();
  const iso = (offset: number) => new Date(now + offset).toISOString();
  const labels = ['A', 'B', 'C', 'D', 'E'];
  const data: ContestDisplayResponse = {
    settings: { ...defaultContestDisplaySettings, enabled: true, scene: 'scoreboardJudge', freeze: { at: iso(-600_000), revealed: false } },
    revision: 1, startedAt: iso(-60_000), serverTime: now, keyActive: true,
    contest: {
      exam: { id: 'fixture', name: 'Judge queue QA', source: 'local', startAt: iso(-3_600_000), endAt: iso(1_800_000),
        beforeStart: false, freezeAt: iso(-600_000), frozen: true, scoring: 'icpc' },
      teams: [{ id: 'x', account: 'x', accounts: ['x'], candidateIds: [], name: 'Fixture Team', organization: '', group: '',
        members: [], isOutOfContest: false, photoUrl: null, organizationLogoUrl: null, media: { screenUrl: null, cameraUrl: null } }],
      problems: labels.map(id => ({ id, label: id, name: id, color: null, maxScore: 100 })),
      standings: [{ teamId: 'x', rank: 1, solved: 1, score: 1, penaltySeconds: 600, medal: null,
        cells: [
          { problemId: 'A', score: null, accepted: true, wrong: 0, pending: 0, seconds: 600, firstBlood: false },
          { problemId: 'B', score: null, accepted: false, wrong: 2, pending: 0, seconds: 0, firstBlood: false },
          { problemId: 'C', score: null, accepted: false, wrong: 0, pending: 1, seconds: 0, firstBlood: false },
          { problemId: 'D', score: null, accepted: false, wrong: 0, pending: 2, seconds: 0, firstBlood: false, frozen: true },
        ] }],
      submissions: [{ id: 'old-pending', teamId: 'x', problemId: 'E', submittedAt: iso(-40_000), seconds: 3560,
        verdict: null, score: null, firstBlood: false }],
      timeline: [], statistics: [], updatedAt: iso(0), sourceError: null,
    },
  };
  await page.route('**/api/exams/fixture/contest-display?*', route => route.fulfill({
    json: { ok: true, data },
  }));
  await page.goto(new URL('/contest-display/fixture', base).href);
  await page.waitForFunction(() => 'fixtureDisplayFeed' in window);
  const emit = (value: ContestDisplayResponse) => page.evaluate(snapshot => {
    (window as unknown as { fixtureDisplayFeed: EventTarget }).fixtureDisplayFeed
      .dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }));
  }, value);
  await emit(data);
  const board = page.getByRole('table', { name: 'Judge Queue' });
  const row = board.getByRole('row').filter({ hasText: 'Fixture Team' });
  await row.waitFor();
  const chip = (label: string, status: string) => row.locator(`[data-status="${status}"][aria-label^="${label} · "]`);
  const background = (label: string, status: string) => chip(label, status).evaluate(element => getComputedStyle(element).backgroundColor);
  const colors = await Promise.all([background('A', 'solved'), background('B', 'wrong'), background('C', 'pending'), background('D', 'frozen')]);
  assert.equal(new Set(colors).size, colors.length);
  await chip('E', 'pending').waitFor();
  const originalRow = await row.elementHandle();
  assert.ok(originalRow);
  data.serverTime = Date.now();
  data.contest.submissions[0].verdict = 'Accepted';
  await emit(data);
  await chip('E', 'solved').waitFor();
  assert.ok(await originalRow.evaluate(el => el.isConnected), 'late verdict must not remount the same row');
  assert.ok(await chip('E', 'solved').evaluate(el => getComputedStyle(el).animationName !== 'none'));
  assert.deepEqual(await Promise.all([background('A', 'solved'), background('B', 'wrong'), background('C', 'pending'), background('D', 'frozen')]), colors);
  if (process.env.CONTEST_DISPLAY_QA_SCREENSHOT) await page.screenshot({ path: process.env.CONTEST_DISPLAY_QA_SCREENSHOT });
  const judgedAt = data.serverTime;
  await emit({ ...data, serverTime: judgedAt + 11_200 });
  await page.waitForFunction(() => document.querySelector('[data-presentation="judge"] [data-exiting="true"]'));
  assert.ok(await originalRow.evaluate(el => getComputedStyle(el).transitionProperty.includes('transform')));
  await emit({ ...data, serverTime: judgedAt + 12_800 });
  await row.waitFor({ state: 'detached' });
  console.log('PASS · preserved four non-current result colors, kept a late verdict on the same row, animated the result and exit');
} finally {
  await browser.close();
}
