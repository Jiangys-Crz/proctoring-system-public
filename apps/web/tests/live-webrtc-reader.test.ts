import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function fixture(post: (url: string, init: any) => Promise<Response>, onReset?: () => void) {
  const requests: { method: string; url: string; body?: string }[] = [];
  const peers: any[] = [];
  class Peer {
    localDescription: any;
    connectionState = 'new';
    onicecandidate: any;
    constructor() { peers.push(this); }
    addTransceiver() {}
    createDataChannel() {}
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:qa\r\na=ice-pwd:qa-password\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\n' }; }
    async setLocalDescription(value: any) {
      this.localDescription = value;
      this.candidate('candidate:early 1 udp 1 127.0.0.1 44819 typ host');
    }
    async setRemoteDescription() {}
    candidate(candidate: string) { this.onicecandidate?.({ candidate: { candidate, sdpMLineIndex: 0, sdpMid: '0' } }); }
    close() { this.connectionState = 'closed'; }
  }
  const source = readFileSync(new URL('../public/live-webrtc.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
  const context = vm.createContext({ URL, AbortController, RTCPeerConnection: Peer, setTimeout, clearTimeout,
    location: { href: 'https://qa.example/monitor' },
    fetch: async (value: any, init: any) => {
      requests.push({ url: String(value), method: init.method, body: init.body });
      return init.method === 'POST' ? post(String(value), init) : new Response(null, { status: 204 });
    }
  });
  vm.runInContext(source, context);
  return { isPlaying: (context as any).isProctorWebRtcPlaying, requests, peers,
    reader: (context as any).createProctorWebRtcReader({ url: '/api/media/whep?sessionId=qa&channel=DESKTOP_SCREEN', onReset }) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('playback checks serialize slow responses, recover after an outage and stop on denial or page exit', async () => {
  const source = readFileSync(new URL('../public/live-playback-access.js', import.meta.url), 'utf8').replace('export function ', 'function ');
  const pending = new Map<number, () => void>(), signals: AbortSignal[] = [], states: string[] = [];
  let id = 0, reply!: (response: Response) => void;
  const context = vm.createContext({
    URL, AbortController, location: { href: 'https://example.test/camera/1?ticket=sample' },
    setTimeout: (fn: () => void) => { pending.set(++id, fn); return id; },
    clearTimeout: (timer: number) => pending.delete(timer),
    fetch: (url: URL, init: RequestInit) => {
      assert.equal(url.searchParams.get('check'), '1');
      assert.equal(url.searchParams.get('ticket'), 'sample');
      signals.push(init.signal!);
      return new Promise<Response>(resolve => { reply = resolve; });
    },
  });
  vm.runInContext(source, context);
  const start = () => context.watchPlaybackAccess(5000, (state: string) => states.push(state));
  const runTimer = () => {
    assert.equal(pending.size, 1);
    const [timer, callback] = [...pending][0];
    pending.delete(timer);
    callback();
  };
  start();
  runTimer();
  runTimer(); // The next timer bounds the outstanding fetch, it cannot launch another one.
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted);
  reply(new Response(null, { status: 503 })); await tick();
  runTimer(); reply(new Response(null, { status: 503 })); await tick();
  runTimer(); reply(new Response(null, { status: 204 })); await tick();
  runTimer(); reply(new Response(null, { status: 403 })); await tick();
  assert.deepEqual(states, ['unavailable', 'granted', 'denied']);
  assert.equal(pending.size, 0);
  const stop = start();
  runTimer(); stop();
  assert.ok(signals.at(-1)!.aborted);
  reply(new Response(null, { status: 401 })); await tick();
  assert.equal(states.length, 3);
  assert.equal(pending.size, 0);
});

test('ICE candidates arriving before and after the answer are sent without delaying the initial offer', async () => {
  let answer: (value: Response) => void = () => {};
  const f = fixture(() => new Promise(resolve => { answer = resolve; }));
  try {
    await tick(); assert.equal(f.requests[0].method, 'POST'); assert.equal(f.requests.length, 1);
    answer(new Response('v=0\r\n', { status: 201, headers: { location: '/api/media/whep?sessionId=qa&channel=DESKTOP_SCREEN&resource=qa-resource' } }));
    await tick();
    assert.equal(f.requests[1].method, 'PATCH'); assert.match(f.requests[1].body!, /candidate:early/);
    assert.match(f.requests[1].body!, /a=ice-ufrag:qa\r\na=ice-pwd:qa-password/);
    f.peers[0].candidate('candidate:late 1 tcp 1 127.0.0.1 443 typ host');
    f.peers[0].candidate('candidate:later 1 udp 1 127.0.0.1 44820 typ host');
    assert.equal(f.requests.length, 2, 'late candidates wait for the batch');
    f.peers[0].onicecandidate({ candidate: null });
    await tick();
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].method, 'PATCH');
    assert.match(f.requests[2].body!, /candidate:late /);
    assert.match(f.requests[2].body!, /candidate:later /);
  } finally { f.reader.close(); }
  await tick(); assert.equal(f.requests.at(-1)!.method, 'DELETE'); assert.equal(f.peers[0].connectionState, 'closed');
});

test('closing during negotiation deletes a late resource without starting another reader', async () => {
  let answer: (value: Response) => void = () => {};
  const f = fixture(() => new Promise(resolve => { answer = resolve; }));
  await tick(); f.reader.close();
  answer(new Response('v=0\r\n', { status: 201, headers: { location: '/api/media/whep?resource=late-resource' } }));
  await tick();
  assert.deepEqual(f.requests.map(r => r.method), ['POST', 'DELETE']);
  assert.equal(f.peers.length, 1); assert.equal(f.peers[0].connectionState, 'closed');
});

test('an upstream resource cannot send authenticated candidate requests to another origin', async () => {
  const f = fixture(async () => new Response('v=0\r\n', { status: 201, headers: { location: 'https://other.example/api/media/whep?resource=bad' } }));
  await tick(); f.reader.close(); await tick();
  assert.deepEqual(f.requests.map(r => r.method), ['POST']);
  assert.equal(f.peers[0].connectionState, 'closed');
});


test('closed-connection placeholder frames never count as a live feed', async () => {
  const f = fixture(async () => new Response('v=0\r\n', { status: 201, headers: { location: '/api/media/whep?resource=qa-resource' } }));
  await tick();
  const video = { readyState: 4, videoWidth: 1920, videoHeight: 1080, srcObject: { getVideoTracks: () => [{ readyState: 'live' }] } };
  try {
    assert.equal(f.isPlaying(f.reader, video), false, 'onplaying during ICE negotiation is not enough');
    f.peers[0].connectionState = 'connected'; assert.equal(f.isPlaying(f.reader, video), true);
    assert.equal(f.isPlaying(f.reader, { ...video, videoWidth: 2, videoHeight: 2 }), false);
    f.reader.close(); assert.equal(f.isPlaying(f.reader, video), false);
  } finally { f.reader.close(); }
});

test('an ended video track clears the old frame immediately while transient mutes preserve playback', async () => {
  let resets = 0;
  const f = fixture(async () => new Response('v=0\r\n', { status: 201,
    headers: { location: '/api/media/whep?resource=qa-resource' } }), () => { resets++; });
  try {
    await tick();
    const peer = f.peers[0];
    const audio = Object.assign(new EventTarget(), { kind: 'audio' });
    const video = Object.assign(new EventTarget(), { kind: 'video' });
    peer.ontrack({ track: audio });
    peer.ontrack({ track: video });
    audio.dispatchEvent(new Event('ended'));
    video.dispatchEvent(new Event('mute'));
    assert.equal(resets, 0);
    video.dispatchEvent(new Event('ended'));
    assert.equal(resets, 1);
    assert.equal(peer.connectionState, 'closed');
    video.dispatchEvent(new Event('ended'));
    assert.equal(resets, 1);
    await tick();
    assert.equal(f.requests.at(-1)?.method, 'DELETE');
  } finally { f.reader.close(); }
});
