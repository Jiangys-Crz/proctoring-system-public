// Build the desktop first. The real desktop shell connects to local test platforms.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const desktop = process.env.PROCTOR_QA_DESKTOP_DIR || fileURLToPath(new URL('../../desktop/', import.meta.url));
const executablePath = process.env.ELECTRON_PATH || createRequire(path.join(desktop, 'package.json'))('electron');
const temp = await mkdtemp(path.join(os.tmpdir(), 'browser-relogin-test-'));

async function listen(server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function exercise(platform: 'HYDRO_BROWSER' | 'NOVAJUDGE') {
  const hydro = platform === 'HYDRO_BROWSER';
  const contestId = hydro ? '633333333333333333333333' : '12';
  const keyName = hydro ? 'x-hydro-proctor-key' : 'x-novajudge-proctor-key';
  const cookieName = hydro ? 'sid' : 'user_token';
  const home = '/contest/' + contestId;
  const sessionId = 'session-' + platform;
  const desktopToken = randomUUID();
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const endAt = new Date(Date.now() + 3_600_000).toISOString();
  const attempts = new Set<string>();
  const proofs = new Map<string, { cookie: string; key: string }>();
  let currentProof: { cookie: string; key: string } | undefined;
  let fail = false;

  const oj = http.createServer((req, res) => {
    assert.ok(!req.headers['x-proctor-session-token']);
    const authorized = currentProof && req.headers.cookie?.includes(cookieName + '=' + currentProof.cookie)
      && req.headers[keyName] === currentProof.key;
    res.setHeader('content-type', 'text/html;charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    const status = authorized ? '<main id="account">考生已登录</main>' : '<main id="anonymous">公开榜单</main>';
    res.end('<title>导航测试</title>' + status);
  });
  const origin = await listen(oj);
  const backendServer = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url !== '/api/client/oj-cookie') {
      assert.ok(!req.url?.includes('/session/start') && !req.url?.includes('/session/finish'));
      res.end(JSON.stringify({ ok: true, data: {} }));
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const { sessionId: id, attemptId, retryId } = JSON.parse(Buffer.concat(parts).toString());
    assert.equal(id, sessionId);
    assert.equal(req.headers['x-proctor-session-token'], desktopToken);
    assert.ok(attemptId);
    attempts.add(attemptId);
    await new Promise(resolve => setTimeout(resolve, 300));
    if (fail) {
      res.statusCode = 502;
      res.end(JSON.stringify({ ok: false, message: '平台暂时不可用，请重试' }));
      return;
    }
    let proof = proofs.get(attemptId);
    if (!proof) {
      proof = { cookie: hydro ? randomUUID() : 'local.' + randomUUID() + '.signature', key: randomUUID().replaceAll('-', '').padEnd(43, 'x') };
      proofs.set(attemptId, proof);
    }
    currentProof = proof;
    res.end(JSON.stringify({ ok: true, data: {
      platform, loginSource: 'PROCTORING', attemptId, retryId, expiresAt: endAt, loginUrl: origin + home,
      proctoringKey: proof.key, cookie: { name: cookieName, value: proof.cookie }
    } }));
  });
  const backend = await listen(backendServer);
  const wrapper = path.join(temp, platform + '.cjs');
  await writeFile(wrapper, `
    const {app} = require('electron');
    app.setPath('userData', ${JSON.stringify(path.join(temp, platform))});
    require(${JSON.stringify(path.join(desktop, 'dist/main/bootstrap.js'))});
  `);
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
  try {
    app = await _electron.launch({ executablePath, args: [wrapper], cwd: desktop, bypassCSP: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(30_000);
    // Startup clears the previous scope before the version check. Seed a session once that reset has completed.
    await page.waitForFunction('typeof reloginPlatform === "function" && state.clientUpdate.phase !== "checking"');
    const exam = {
      id: 'qa', name: '程序设计竞赛', platform, platformBaseUrl: origin, platformContestId: contestId,
      startAt: startedAt, endAt, durationMinutes: 60
    };
    await page.evaluate(`(async () => {
      state.serverUrl = ${JSON.stringify(backend)};
      state.sessionServerOrigin = state.serverUrl;
      state.sessionToken = ${JSON.stringify(desktopToken)};
      state.exam = ${JSON.stringify(exam)};
      state.session = {id: ${JSON.stringify(sessionId)}, status:'IN_EXAM', startedAt: state.exam.startAt, effectiveEndAt: state.exam.endAt};
      state.candidate = {name:'测试考生', examNumber:'001'};
      state.requirements = {requireFrontCamera:false, requireSecondCamera:false};
      synchronizeExamClock({serverNow:new Date().toISOString()}, state.serverUrl);
      await configureContestBrowser();
      await enterApproved();
    })()`);
    await page.waitForFunction('state.contestPageLoaded && !state.contestPageLoading');
    const relogin = page.locator('#platformReloginBtn');
    const guest = (code: string) => page.evaluate(src => (window as any).eval('state.activeBrowserTab.view').executeJavaScript(src), code);
    await relogin.waitFor();
    assert.equal(await guest('document.querySelector("main").id'), 'account');
    await guest("document.body.insertAdjacentHTML('beforeend','<textarea></textarea>'); document.querySelector('textarea').value='草稿保持原样'");

    await app.evaluate(async ({ session }, args) => {
      await session.fromPartition('persist:proctor-oj').cookies.remove(args.url, args.name);
    }, { url: origin, name: cookieName });
    currentProof = undefined;
    await page.evaluate(`openBrowserTab(${JSON.stringify(origin + home + '/scoreboard')})`);
    await page.waitForFunction('state.browserTabs.length === 2 && state.activeBrowserTab.loaded');
    assert.equal(await guest('document.querySelector("main").id'), 'anonymous');

    fail = true;
    await relogin.click();
    await page.waitForFunction('state.platformRelogin === null && !document.getElementById("platformReloginBtn").disabled');
    assert.equal(attempts.size, 2);
    assert.equal(await guest('document.querySelector("main").id'), 'anonymous');

    fail = false;
    await relogin.click();
    await page.evaluate('reloginPlatform()');
    await page.waitForFunction('state.platformRelogin === null');
    assert.equal(attempts.size, 3);
    assert.equal(await guest('document.querySelector("main").id'), 'account');
    assert.equal(await guest('location.pathname'), home);

    await page.evaluate('activateBrowserTab(state.browserTabs[0])');
    assert.equal(await guest('document.querySelector("textarea").value'), '草稿保持原样');
    await relogin.click();
    await page.waitForFunction('state.platformRelogin === null');
    assert.equal(await guest('document.querySelector("textarea").value'), '草稿保持原样');
    assert.equal(await guest(`document.cookie.includes("${cookieName}=")`), false);
    assert.equal(await page.evaluate('state.session.startedAt'), startedAt);
    assert.equal(await page.evaluate('state.session.id'), sessionId);
    if (process.env.PROCTOR_QA_SCREENSHOT && !hydro) {
      await page.locator('#actionToast').waitFor({ state: 'hidden' });
      await page.locator('.examTopbar').screenshot({ path: process.env.PROCTOR_QA_SCREENSHOT });
    }
    await page.evaluate('state.exam.platform="HYDRO"; syncPlatformRelogin()');
    assert.equal(await relogin.isVisible(), false);
    console.log(platform + ' relogin: new cookie, anonymous scoreboard, retry, current and background drafts, and original session verified');
  } finally {
    await app?.close();
    oj.close();
    backendServer.close();
  }
}
try {
  await exercise('NOVAJUDGE');
  await exercise('HYDRO_BROWSER');
} finally {
  await rm(temp, { recursive: true, force: true });
}
