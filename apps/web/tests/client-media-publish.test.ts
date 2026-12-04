import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST as offer } from '../src/app/api/client/whip/route';
import { GET as issueToken } from '../src/app/api/client/media-publish/route';
import { POST as gatewayAuth } from '../src/app/api/media/auth/route';
import { prisma } from '../src/lib/db';
import { hashClientSessionToken } from '../src/lib/client-auth';
import { liveChannels, type LiveChannel } from '../src/lib/media-read-token';

test('RTMP credentials share in-flight session reads across three channels and apply new policies at the gateway', async t => {
  const desktop = 'mock-desktop', mobile = 'mock-mobile';
  const session = {
    examId: 'exam', status: 'IN_EXAM', revokedAt: null as Date | null,
    startAt: new Date(0), endAt: new Date(Date.now() + 60_000), flexible: false,
    roomId: 'room' as string | null, roomNeedsFront: true, roomNeedsSecond: true,
    desktopTokenHash: hashClientSessionToken(desktop), miniProgramTokenHash: hashClientSessionToken(mobile),
    saveFullRecording: false, saveIncidentRecording: false, reactionEnabled: false, examChangedSinceLogin: false,
  };
  let reads = 0;
  const originalQuery = prisma.$queryRaw;
  t.after(() => { prisma.$queryRaw = originalQuery; });
  prisma.$queryRaw = (async (...args: unknown[]) => {
    reads++;
    await new Promise(resolve => setImmediate(resolve));
    return [{ ...session, id: args.at(-1) }];
  }) as typeof prisma.$queryRaw;
  const env = { MEDIA_RTMPS_PUBLIC_BASE: 'rtmps://media.test', SESSION_SECRET: 'synthetic-media-test',
    LIVE_RECORDING_DIR: '/isolated-recording-test', MEDIA_API_INTERNAL_BASE: 'http://media.test', MEDIA_WHIP_INTERNAL_BASE: 'http://gateway.test' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  const issue = (id: string, channel: LiveChannel, credential = channel === 'MOBILE_CAMERA' ? mobile : desktop) =>
    issueToken(new Request(`http://localhost/api/client/media-publish?sessionId=${id}&channel=${channel}`,
      { headers: { 'x-proctor-session-token': credential } }));
  const responses = await Promise.all(Array.from({ length: 200 }, (_, i) =>
    liveChannels.map(channel => issue(`candidate-${i}`, channel))).flat());
  assert.equal(responses.filter(response => response.status === 200).length, 600);
  assert.equal(reads, 200);
  const token = (await responses[2].json()).data.token;
  const auth = () => gatewayAuth(new Request('http://localhost/api/media/auth', { method: 'POST',
    body: JSON.stringify({ action: 'publish', protocol: 'rtmp', path: 'live/candidate-0_MOBILE_CAMERA', token }) }));
  assert.equal((await auth()).status, 204);
  session.roomNeedsSecond = false;
  assert.equal((await auth()).status, 401);
  assert.equal((await issue('candidate-0', 'MOBILE_CAMERA')).status, 403);
  assert.equal((await issue('candidate-0', 'DESKTOP_SCREEN', mobile)).status, 401);
  session.roomNeedsSecond = true;
  session.roomId = null;
  assert.equal((await issue('candidate-0', 'DESKTOP_SCREEN')).status, 403);
  session.roomId = 'room';
  session.endAt = new Date(0);
  assert.equal((await auth()).status, 401);
  session.endAt = new Date(Date.now() + 60_000);
  session.revokedAt = new Date();
  assert.equal((await auth()).status, 401);

  await t.test('reconnect after opting out disables the existing path and rejects a previously issued recording credential', async child => {
    let record = true, controlReady = true;
    const name = 'live/previously-recorded_DESKTOP_SCREEN';
    const marker = prisma.systemSetting.findUnique;
    child.after(() => { prisma.systemSetting.findUnique = marker; });
    prisma.systemSetting.findUnique = (async () => null) as unknown as typeof marker;
    const calls: string[] = [];
    child.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      assert.ok(url.pathname.endsWith(name));
      calls.push(init?.method || 'GET');
      if (!controlReady) return new Response(null, { status: 503 });
      if (init?.method === 'POST') return new Response(null, { status: 400 });
      if (init?.method === 'PATCH') { record = JSON.parse(String(init.body)).record; return Response.json({ status: 'ok' }); }
      return Response.json({ name, record, recordPath: '/live-recordings/%path/100/%Y-%m-%d_%H-%M-%S-%f', recordSegmentDuration: '1m0s' });
    });
    session.revokedAt = null;
    session.saveFullRecording = true;
    const oldToken = (await (await issue('previously-recorded', 'DESKTOP_SCREEN')).json()).data.token;
    session.saveFullRecording = false;
    session.examChangedSinceLogin = true;
    const stale = await gatewayAuth(new Request('http://localhost/api/media/auth', { method: 'POST', body: JSON.stringify({
      action: 'publish', protocol: 'rtmp', path: name, token: oldToken,
    }) }));
    assert.equal(stale.status, 401);
    controlReady = false;
    assert.equal((await issue('previously-recorded', 'DESKTOP_SCREEN')).status, 503);
    controlReady = true;
    assert.equal((await issue('previously-recorded', 'DESKTOP_SCREEN')).status, 200);
    assert.equal(record, false);
    assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET', 'PATCH']);
    session.examChangedSinceLogin = false;
  });

  await t.test('required recording must be ready before issuing RTMP credentials or forwarding a WHIP offer', async child => {
    session.revokedAt = null;
    session.saveFullRecording = true;
    const marker = prisma.systemSetting.findUnique;
    child.after(() => { prisma.systemSetting.findUnique = marker; });
    prisma.systemSetting.findUnique = (async () => null) as unknown as typeof marker;
    let controlReady = false, upstreamOffers = 0;
    child.mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = new URL(input);
      if (url.hostname === 'gateway.test') {
        upstreamOffers++;
        return new Response('v=0\r\n', { status: 201, headers: { 'content-type': 'application/sdp' } });
      }
      assert.equal(url.hostname, 'media.test');
      if (!controlReady) return new Response(null, { status: 503 });
      if (url.pathname.includes('/paths/get/')) return new Response(null, { status: 404 });
      assert.ok(url.pathname.includes('/paths/add/'));
      return Response.json({ status: 'ok' });
    });
    const whip = () => offer(new Request('http://localhost/api/client/whip?sessionId=candidate-0&channel=MOBILE_CAMERA', {
      method: 'POST', headers: { 'x-proctor-session-token': mobile, 'content-type': 'application/sdp' }, body: 'v=0\r\n',
    }));
    for (const response of await Promise.all([issue('candidate-0', 'DESKTOP_SCREEN'), whip()])) {
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('retry-after'), '2');
      assert.match((await response.json()).message, /录像服务/);
    }
    assert.equal(upstreamOffers, 0);
    controlReady = true;
    assert.equal((await issue('candidate-0', 'DESKTOP_SCREEN')).status, 200);
    assert.equal((await whip()).status, 201);
    assert.equal(upstreamOffers, 1);
    delete process.env.LIVE_RECORDING_DIR;
    assert.equal((await whip()).status, 503);
    session.saveFullRecording = false;
    assert.equal((await whip()).status, 201);
  });
});
