/** Acceptance test against a local instance. Synchronization reads the public association directory. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { prisma } from '../src/lib/db';
import { createSessionToken } from '../src/lib/auth';
import type { ReactionBrandingView } from '../src/lib/reaction-branding-contract';

const base = (process.env.REACTION_TEST_BASE || process.env.APP_BASE_URL || 'http://localhost:4031').replace(/\/$/, '');
const output = path.resolve(process.env.REACTION_BRANDING_UI_OUTPUT || '.local/reaction-branding-ui');
const database = new URL(process.env.DATABASE_URL || 'mysql://invalid/invalid');
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname), 'A local HTTP server is required');
assert(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) && (/reaction/i.test(database.pathname) || database.pathname === '/settingsqa'), 'A local isolated Reaction database is required');
const endpoint = base + '/api/settings/reaction-branding';
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  await fs.mkdir(output, { recursive: true });
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE' } });
  browser = await chromium.launch({ executablePath: process.env.REACTION_CHROME_PATH, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1080 }, reducedMotion: 'reduce' });
  const origin = new URL(base).origin;
  const externalOrigins = new Set<string>();
  await context.route('**/*', route => {
    const target = new URL(route.request().url()).origin;
    if (target === origin) return route.continue();
    externalOrigins.add(target);
    return route.abort();
  });
  await context.addCookies([{ name: 'cwnupaa_proctor_session', value: createSessionToken(admin), url: base, httpOnly: true }]);
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const panel = page.locator('#organizations');
  const response = await page.goto(base + '/dashboard/system#reaction-branding', { waitUntil: 'domcontentloaded' });
  assert.equal(response?.status(), 200);
  await panel.getByRole('heading', { name: '组织管理', exact: true }).waitFor();
  assert.equal(await panel.locator('input[type=file]').count(), 0);
  assert.equal(await panel.getByRole('link', { name: '协会官网' }).count(), 0);

  const synchronize = panel.getByRole('button', { name: '同步组织', exact: true });
  const [syncResponse] = await Promise.all([
    page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST', { timeout: 600_000 }),
    synchronize.click(),
  ]);
  const syncResult = await syncResponse.json();
  assert.equal(syncResponse.status(), 200, syncResult.message);
  const view: ReactionBrandingView = syncResult.data;
  assert(view.syncedAt && view.organizations.length > 0, 'The public association directory must contain an organization with a logo');
  await panel.getByRole('status').filter({ hasText: `组织目录已同步，共 ${view.organizations.length} 个组织。` }).waitFor();
  assert.equal(await panel.locator('time').getAttribute('datetime'), view.syncedAt);
  const first = view.organizations[0];
  const search = panel.getByRole('searchbox', { name: '搜索组织' });
  await search.fill(first.name);
  const firstLogo = panel.getByRole('img', { name: `${first.name} LOGO`, exact: true }).first();
  await firstLogo.evaluate((image: HTMLImageElement) => image.decode());
  assert.equal(await firstLogo.getAttribute('src'), first.previewUrl + '?size=thumbnail');
  const cookie = 'cwnupaa_proctor_session=' + createSessionToken(admin);
  let thumbnailBytes = 0, originalBytes = 0;
  for (const source of new Set(view.organizations.map(item => item.previewUrl))) {
    const fullUrl = new URL(source, base), thumbUrl = new URL(source + '?size=thumbnail', base);
    assert.equal(fullUrl.origin, origin);
    assert.equal(thumbUrl.origin, origin);
    const original = await fetch(fullUrl, { headers: { cookie } });
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-type'), 'image/png');
    originalBytes += (await original.arrayBuffer()).byteLength;
    const resized = await fetch(thumbUrl, { headers: { cookie } });
    assert.equal(resized.status, 200);
    assert.equal(resized.headers.get('content-type'), 'image/webp');
    assert.match(resized.headers.get('cache-control') || '', /private, no-cache/);
    const bytes = Buffer.from(await resized.arrayBuffer());
    const image = await sharp(bytes).metadata();
    assert(image.width && image.height && Math.max(image.width, image.height) <= 128);
    thumbnailBytes += bytes.length;
    const etag = resized.headers.get('etag');
    assert(etag);
    const hit = await fetch(thumbUrl, { headers: { cookie, 'if-none-match': etag } });
    assert.equal(hit.status, 304);
    assert.equal((await hit.arrayBuffer()).byteLength, 0);
    assert.equal((await fetch(thumbUrl, { headers: { 'if-none-match': etag } })).status, 401);
  }
  console.log(`Official organization LOGOs: ${originalBytes} original bytes, ${thumbnailBytes} preview bytes. Conditional responses were empty and required a session.`);
  await search.fill('____no_matching_organization____');
  await panel.getByText('没有匹配的学校或学院').waitFor();
  await search.fill('');

  await panel.getByRole('button', { name: '更改', exact: true }).click();
  const options = await panel.getByLabel('选择默认标识').locator('option').evaluateAll(items => items.map(item => (item as HTMLOptionElement).value));
  assert.deepEqual(new Set(options), new Set(['', ...view.organizations.map(org => org.logoId)]));
  await panel.getByRole('button', { name: '取消', exact: true }).click();

  // Simulate an inaccessible source without modifying the directory or the default.
  const failSync = async (route: import('playwright-core').Route) => route.fulfill({
    status: 502, contentType: 'application/json', body: JSON.stringify({ ok: false, message: '协会官网暂不可用' }),
  });
  await page.route(endpoint, failSync);
  await synchronize.click();
  await panel.getByRole('alert').filter({ hasText: '协会官网暂不可用' }).waitFor();
  await firstLogo.waitFor();
  assert.equal(await panel.locator('time').getAttribute('datetime'), view.syncedAt);
  await page.unroute(endpoint, failSync);
  await page.goto(base + '/dashboard/system#organizations', { waitUntil: 'domcontentloaded' });
  await page.reload();
  await firstLogo.waitFor();

  const origins = await panel.getByRole('img').evaluateAll(async elements => {
    await Promise.all(elements.map(async element => {
      const image = element as HTMLImageElement;
      image.loading = 'eager';
      await image.decode();
    }));
    return elements.map(element => new URL((element as HTMLImageElement).currentSrc).origin);
  });
  assert.ok(origins.length > 0 && origins.every(source => source === origin));
  await panel.screenshot({ path: path.join(output, 'system-organizations.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Organization panel must fit narrow viewport');
  await panel.screenshot({ path: path.join(output, 'system-organizations-mobile.png') });
  assert.deepEqual([...externalOrigins], [], 'Organization management must work using the proctoring origin alone');
  assert.deepEqual(errors, []);
  console.log(`Verified ${view.organizations.length} synchronized organizations, LOGO preview, directory search, default options, sync failure and mobile layout.`);
} finally {
  await browser?.close();
  await prisma.$disconnect();
}
