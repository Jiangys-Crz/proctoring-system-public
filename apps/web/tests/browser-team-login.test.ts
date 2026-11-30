import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTeamCandidateRows, parseCandidateCsv } from '../src/lib/candidate-import';
import { loginHydroBrowser } from '../src/lib/hydro-browser';
import { loginNovaJudge } from '../src/lib/novajudge';

const origin = 'https://judge.example.test';
const hydroContestId = '0123456789abcdefabcdef01';
const novaContestId = 12;
const proctoringKey = 'k'.repeat(43);
const sid = 'abcdefghijklmnopqrstuv0123456789';

const rosters = [
  {
    name: 'the shared team account',
    shared: true,
    rows: '星队,2,李四,002,,,\n星队,1,张三,001,0000123,team-pw,A01',
    credentials: [{ username: '0000123', password: 'team-pw' }],
  },
  {
    name: 'separate team member accounts',
    shared: false,
    rows: '星队,1,张三,001,0000123,member-one,A01\n星队,2,李四,002,0000456,member-two,A02',
    credentials: [{ username: '0000123', password: 'member-one' }, { username: '0000456', password: 'member-two' }],
  },
];

function importRoster(platform: 'NOVAJUDGE' | 'HYDRO_BROWSER', { shared, rows }: (typeof rosters)[number]) {
  const provider = platform === 'NOVAJUDGE' ? 'NovaJudge' : 'HydroOJ';
  const headers = `队伍名称,成员次序,姓名,学号,${provider} 账号,${provider} 密码,座位号`;
  const candidates = parseCandidateCsv(`${headers}\n${rows}`, platform);
  return shared ? mergeTeamCandidateRows(candidates) : candidates;
}

for (const roster of rosters) {
  const { name, credentials } = roster;
  test(`NovaJudge browser login sends imported credentials for ${name}`, async t => {
    const requests: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, `${origin}/api/cli/login`);
      const payload = JSON.parse(String(init.body));
      requests.push(payload);
      return Response.json({ token: 'judge-token', loginSource: 'PROCTORING', proctoringKey,
        user: { username: payload.username, contestId: novaContestId, role: 'TEAM' } });
    });

    for (const candidate of importRoster('NOVAJUDGE', roster)) {
      const proof = await loginNovaJudge({ platformBaseUrl: origin, platformContestId: String(novaContestId), novaJudgeApiKey: 'authorized-key' }, candidate);
      assert.equal(proof.cookie.value, 'judge-token');
    }
    assert.deepEqual(requests, credentials.map(credential => ({ ...credential, contestId: novaContestId, loginSource: 'PROCTORING' })));
  });

  test(`HydroOJ browser login binds imported credentials for ${name}`, async t => {
    const base = `${origin}/d/acm`;
    const authentications: unknown[] = [];
    const bindings: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url === `${origin}/login`) {
        const body = init.body as URLSearchParams;
        authentications.push({ username: body.get('uname'), password: body.get('password') });
        return Response.json({}, { headers: { 'set-cookie': `sid=${sid}; Path=/` } });
      }
      assert.equal(url, `${base}/api/proctor/browser-contest/${hydroContestId}`);
      assert.equal(new Headers(init.headers).get('cookie'), `sid=${sid}`);
      bindings.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, data: { contestId: hydroContestId, proctoringKey } });
    });

    for (const candidate of importRoster('HYDRO_BROWSER', roster)) {
      const proof = await loginHydroBrowser({ platformBaseUrl: base, platformContestId: hydroContestId }, candidate,
        { baseUrl: origin, apiKey: 'authorized-key' });
      assert.equal(proof.cookie.value, sid);
    }
    assert.deepEqual(authentications, credentials);
    assert.deepEqual(bindings, credentials.map(({ username }) => ({ action: 'bind', username })));
  });
}
