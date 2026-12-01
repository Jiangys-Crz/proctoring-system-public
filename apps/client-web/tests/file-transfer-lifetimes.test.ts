import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { acquireContestImage } from '../src/lib/contest-image-downloads';

test('contest image consumers share a download and release its object URL after the last consumer', async () => {
  let requests = 0;
  const read = async () => { requests++; return new Blob(['fixture']); };
  const first = acquireContestImage('fixture:shared', read);
  const second = acquireContestImage('fixture:shared', read);
  const url = await first.url;
  assert.equal(url, await second.url);
  assert.equal(requests, 1);
  first.release();
  await Promise.resolve();
  assert.equal(await (await fetch(url)).text(), 'fixture');
  second.release();
  await Promise.resolve();
  await assert.rejects(fetch(url), TypeError);
});

test('contest image requests are bounded and releasing a queued image prevents its transfer', async () => {
  const loaders: Array<() => void> = [];
  let started = 0;
  const read = () => {
    started++;
    return new Promise<Blob>(resolve => loaders.push(() => resolve(new Blob(['image']))));
  };
  const images = Array.from({ length: 6 }, (_, index) => acquireContestImage(`fixture:queued:${index}`, read));
  assert.equal(started, 4);
  const removed = assert.rejects(images[4].url, { name: 'AbortError' });
  images[4].release();
  await removed;
  loaders[0]();
  await images[0].url;
  assert.equal(started, 5);
  loaders.slice(1).forEach(complete => complete());
  await Promise.all(images.filter((_, index) => index !== 4).map(image => image.url));
  images.forEach(image => image.release());
});

test('a failed second login upload reuses the grant and successful photo, and duplicate submits do not start another transfer', async () => {
  const component = readFileSync(new URL('../src/components/CandidateApp.tsx', import.meta.url), 'utf8');
  const source = ts.createSourceFile('CandidateApp.tsx', component, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = new Map<string, string>();
  function collect(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && ['uploadPath', 'submitLoginRequest'].includes(node.name.text)) {
      functions.set(node.name.text, node.getText(source));
      return;
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  assert.equal(functions.size, 2);
  const code = [...functions.values()].join('\n');
  const uploads: string[] = [];
  const messages: string[] = [];
  let grants = 0, submits = 0, releaseVideo!: () => void;
  const api = {
    upload: async (_path: string, _data: Blob, _name: string, fields: { channel: string; uploadTicket: string }) => {
      assert.equal(fields.uploadTicket, 'test-grant');
      uploads.push(fields.channel);
      if (uploads.length === 2) {
        await new Promise<void>(resolve => { releaseVideo = resolve; });
        throw new Error('Connection interrupted');
      }
      return { segment: { id: fields.channel, objectPath: `owned/${fields.channel}` } };
    },
    request: async (_path: string, init: RequestInit) => {
      submits++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.identityPhotoPath, 'owned/IDENTITY_PHOTO');
      assert.equal(body.roomVideoPath, 'owned/ROOM_VIDEO');
      return { id: 'request', sessionId: 'session', miniProgramSessionToken: 'token', requirements: {} };
    },
  };
  class ClientApi {
    async request() {
      grants++;
      return { uploadTicket: 'test-grant', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    }
  }
  const noop = () => {};
  const context = vm.createContext({
    api, ClientApi, Error, ClientApiError: class extends Error {}, apiBase: 'https://fixture.test',
    submittingLoginRef: { current: false }, materialUploadRef: { current: null },
    selectedExam: { id: 'exam', contestType: 'INDIVIDUAL' }, roomRequirements: { requireSecondCamera: true },
    credentialTicket: '', pairCode: '123456', deviceId: 'device', form: {},
    identityPhoto: new Blob(['photo']), roomVideo: new Blob(['video']),
    localStorage: { setItem: noop }, STORAGE: {}, window: { scrollTo: noop },
    extensionForMime: () => 'webm', setBusy: noop, setMessage: (message: string) => messages.push(message),
    setSessionId: noop, setSessionToken: noop, setLoginRequestId: noop, setSession: noop,
    setRoomRequirements: noop, setIdentityPhoto: noop, setRoomVideo: noop, setStep: noop,
  });
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const first = context.submitLoginRequest();
  await new Promise(resolve => setImmediate(resolve));
  await context.submitLoginRequest();
  releaseVideo();
  await first;
  assert.equal(messages.at(-1), 'Connection interrupted');
  await context.submitLoginRequest();
  assert.equal(grants, 1);
  assert.deepEqual(uploads, ['IDENTITY_PHOTO', 'ROOM_VIDEO', 'ROOM_VIDEO']);
  assert.equal(submits, 1);
  assert.equal(context.materialUploadRef.current, null);
});
