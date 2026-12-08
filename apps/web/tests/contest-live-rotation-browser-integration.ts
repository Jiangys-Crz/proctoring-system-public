// Run against a local Next server using the same isolated MySQL database and session secret.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium, type Page } from 'playwright-core';
import sharp from 'sharp';
import { createSessionToken } from '../src/lib/auth';
import { contestLivePhotoAccountHash } from '../src/lib/contest-live-broadcast';
import type { ContestLiveResponse } from '../src/lib/contest-live-settings';
import { prisma } from '../src/lib/db';

const base = process.env.CONTEST_LIVE_QA_BASE || 'http://127.0.0.1:4031';
const database = new URL(process.env.DATABASE_URL!);
assert(['localhost', '127.0.0.1'].includes(new URL(base).hostname));
assert(['localhost', '127.0.0.1'].includes(database.hostname) && /qa/i.test(database.pathname));
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
let examId: string | undefined, userId: string | undefined;

async function showsPhoto(page: Page, teamId: string, photoId: string, timeout = 20_000) {
  await page.waitForFunction(({ teamId, photoId }) => {
    const img = document.querySelector<HTMLImageElement>(`.TeamViewContainer[data-teamid="${teamId}"] img[alt="Team photo"]`);
    return img && img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0
      && new URL(img.currentSrc).pathname.endsWith('/photos/' + photoId);
  }, { teamId, photoId }, { polling: 100, timeout });
}

try {
  const director = await prisma.user.create({ data: { username: 'rotation-' + randomUUID() } });
  userId = director.id;
  const startAt = new Date(Date.now() - 30 * 60_000), endAt = new Date(Date.now() + 60 * 60_000);
  const exam = await prisma.exam.create({ data: {
    examCode: randomUUID().slice(0, 10), name: '轮播测试', startAt, latestStartAt: endAt, endAt, durationMinutes: 90,
    platform: 'HYDRO', platformBaseUrl: base, platformContestId: 'rotation', contestType: 'INDIVIDUAL',
    contestRule: 'XCPC', rules: '', createdById: director.id, administrators: { create: { userId: director.id } },
    candidates: { create: ['A', 'B', 'C'].map((name, i) => ({ name, examNumber: name, seatNo: String(i + 1), password: randomUUID() })) },
  }, include: { candidates: true } });
  examId = exam.id;
  const photos = new Map<string, string>();
  for (const team of exam.candidates.filter(item => item.examNumber !== 'B')) {
    const bytes = await sharp({ create: { width: 12, height: 10, channels: 3, background: team.examNumber === 'A' ? 'red' : 'blue' } }).webp().toBuffer();
    const photo = await prisma.contestLivePhoto.create({ data: {
      examId, accountHash: contestLivePhotoAccountHash(team.examNumber), image: new Uint8Array(bytes),
    } });
    photos.set(team.id, photo.id);
  }
  const manager = await browser.newContext({ baseURL: base });
  await manager.addCookies([{ name: 'cwnupaa_proctor_session', value: createSessionToken(director), url: base }]);
  const api = '/api/exams/' + examId + '/contest-live';
  const snapshot = async (): Promise<ContestLiveResponse> => {
    const result = await manager.request.get(api);
    assert.equal(result.status(), 200);
    return (await result.json()).data;
  };
  const firstId = [...photos.keys()][0]!;
  assert.equal((await manager.request.patch(api, { data: {
    freeze: { at: new Date(Date.now() + 30 * 60_000).toISOString() }, teamSlots: [{ teamId: firstId, primary: 'photo', secondary: 'empty' }],
    widgets: { queue: false, clock: false, statistics: false },
  } })).status(), 200);
  const grant = await manager.request.post(api + '/access');
  assert.equal(grant.status(), 200);
  const { data: { key } } = await grant.json();
  const url = base + '/contest-live/' + examId;
  const controlUrl = '/dashboard/live/contests/' + examId + '?tab=teamview';
  const admin = await manager.newPage(), preview = await manager.newPage(), obs = await browser.newPage();
  await Promise.all([admin.goto(controlUrl), preview.goto(url + '?preview=1'), obs.goto(url + '?noStatus&key=' + key)]);
  await Promise.all([preview, obs].map(page => showsPhoto(page, firstId, photos.get(firstId)!, 90_000)));

  const button = (name: string) => admin.getByRole('button', { name, exact: true });
  const start = button('自动轮播'), stop = button('停止轮播');
  for (const layout of ['两队对比', '分屏']) {
    await button(layout).click();
    assert.equal(await start.count(), 0);
    assert.equal(await stop.count(), 0);
  }
  await button('单队伍').click();
  const main = admin.getByRole('group', { name: '主媒体', exact: true });
  const auxiliary = admin.getByRole('group', { name: '辅助媒体', exact: true });
  await main.getByRole('button', { name: '空', exact: true }).click();
  assert(await start.isDisabled());
  await main.getByRole('button', { name: '电脑屏幕' }).click();
  await auxiliary.getByRole('button', { name: '队伍照片' }).click();
  await admin.getByLabel('显示答题状态').uncheck();
  await admin.getByLabel('显示提交时间线').uncheck();
  await start.click();
  await stop.waitFor();
  const { settings } = await snapshot();
  const rotation = settings.teamRotation;
  assert(rotation);
  assert.equal(rotation.primary, 'screen');
  assert.equal(rotation.secondary, 'photo');
  assert.equal(rotation.showTaskStatus, false);
  assert.equal(rotation.showTimeLine, false);
  const current = settings.teamSlots?.[0]?.teamId;
  assert(current && photos.has(current));
  const next = [...photos.keys()].find(id => id !== current)!;
  await Promise.all([preview, obs].map(page => showsPhoto(page, current, photos.get(current)!)));
  const previousPhotoUrl = await obs.locator(`.TeamViewContainer[data-teamid="${current}"] img[alt="Team photo"]`).first()
    .evaluate(element => (element as HTMLImageElement).currentSrc);

  // A viewer must rotate even after the director leaves the page. B has no selected media.
  await admin.goto('about:blank');
  await Promise.all([preview, obs].map(page => showsPhoto(page, next, photos.get(next)!)));
  assert(Date.now() - Date.parse(rotation.startedAt) >= 10_000, 'the second eligible team aired too early');
  assert.equal((await obs.request.get(previousPhotoUrl)).status(), 403);
  await admin.goto(controlUrl);
  assert.equal(await stop.getAttribute('aria-pressed'), 'true');
  // Loading the director again can span another turn. Compare with the team
  // on air during the actual PATCH, rather than the last one seen before navigation.
  let requestTime = 0;
  const [stoppedResponse] = await Promise.all([
    admin.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname === api),
    admin.waitForRequest(req => req.method() === 'PATCH' && new URL(req.url()).pathname === api).then(() => { requestTime = Date.now(); }),
    stop.click(),
  ]);
  const responseTime = Date.now();
  assert.equal(stoppedResponse.status(), 200);
  await start.waitFor();
  const stopped = (await snapshot()).settings;
  assert.equal(stopped.teamRotation, null);
  const pinned = stopped.teamSlots?.[0]?.teamId;
  const eligible = [...photos.keys()].sort();
  const expected = (at: number) => eligible[Math.floor((at - Date.parse(rotation.startedAt)) / 10_000) % eligible.length];
  assert.ok(pinned && [expected(requestTime), expected(responseTime)].includes(pinned));
  await Promise.all([preview, obs].map(page => showsPhoto(page, pinned, photos.get(pinned)!)));
  console.log('PASS · single-team controls, disabled empty media, matching primary/auxiliary settings, real 10s rotation without the director, authenticated preview, private OBS photos and stop on current team');
} finally {
  await browser.close();
  if (examId) await prisma.exam.delete({ where: { id: examId } });
  if (userId) await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
}
