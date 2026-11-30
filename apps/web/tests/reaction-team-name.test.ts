import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveReactionTeamIdentity, resolveReactionTeamName } from '../src/lib/reaction-team-name';

const input = {
  examId: 'exam-15', teamId: 'sample-team',
  candidate: { examId: 'exam-15', examNumber: 'sample-team', teamName: null as string | null, name: '123' },
  teamEvent: { examId: 'exam-15', type: 'teams', remoteId: 'sample-team', payload: { id: 'sample-team', name: '示例大学队伍' } },
};

test('an explicit team name takes priority over the exact CCS team record', () => {
  assert.equal(resolveReactionTeamName({ ...input, candidate: { ...input.candidate, teamName: '  校内队名  ' } }), '校内队名');
});

test('a missing or blank team name uses CCS, never the personal candidate name', () => {
  assert.equal(resolveReactionTeamName(input), '示例大学队伍');
  assert.equal(resolveReactionTeamName({ ...input, candidate: { ...input.candidate, teamName: ' \n ' } }), '示例大学队伍');
  assert.equal(resolveReactionTeamName({ ...input, candidate: null }), '示例大学队伍');
});

test('missing CCS data falls back to the team account without reusing old personal-name snapshots', () => {
  const historical = { ...input, teamName: '123', teamEvent: null };
  assert.equal(resolveReactionTeamName(historical), 'sample-team');
});

test('candidate names from another exam or team cannot replace the exact CCS name', () => {
  for (const mismatch of [{ examId: 'exam-16' }, { examNumber: 'other-team' }]) {
    assert.equal(resolveReactionTeamName({ ...input, candidate: { ...input.candidate, teamName: '错误队伍', ...mismatch } }), '示例大学队伍');
  }
});

test('CCS records must match exam, event type, remote ID and payload ID exactly', () => {
  for (const mismatch of [
    { examId: 'exam-16' }, { type: 'submissions' }, { remoteId: 'other-team' },
    { payload: { id: 'other-team', name: '错误队伍' } }, { payload: { name: '无队伍账号' } },
  ]) {
    assert.equal(resolveReactionTeamName({ ...input, teamEvent: { ...input.teamEvent, ...mismatch } }), 'sample-team');
  }
});

test('deleted, malformed or unnamed CCS teams cannot contribute a display name', () => {
  for (const payload of [null, [], 'not-a-team', { id: 'sample-team', name: '旧队伍', __reactionDeleted: true },
    { id: 'sample-team', name: '  ' }, { id: 'sample-team', name: null }, { id: 'sample-team', name: 123 }]) {
    assert.equal(resolveReactionTeamName({ ...input, teamEvent: { ...input.teamEvent, payload } }), 'sample-team');
  }
});

test('a valid CCS rename is used without changing or trusting the stored Reaction snapshot', () => {
  const historical = { ...input, teamName: '123', teamEvent: { ...input.teamEvent, payload: { id: 'sample-team', name: ' 新队名 ' } } };
  assert.equal(resolveReactionTeamName(historical), '新队名');
  assert.equal(historical.teamName, '123');
});

test('identity reports the validated source used by generated-video metadata', () => {
  assert.deepEqual(resolveReactionTeamIdentity(input), { teamName: '示例大学队伍', source: 'CCS_TEAM_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...input, candidate: { ...input.candidate, teamName: '指定队名' } }), { teamName: '指定队名', source: 'CANDIDATE_TEAM_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...input, teamEvent: null }), { teamName: 'sample-team', source: 'TEAM_ID' });
});

test('INDIVIDUAL contests display the candidate personal name before CCS or account fallback', () => {
  const individual = {
    examId: 'exam-ind',
    teamId: 'wu_besti_001',
    contestType: 'INDIVIDUAL' as const,
    candidate: { examId: 'exam-ind', examNumber: 'wu_besti_001', name: '  吴同心  ', teamName: '忽略队名' },
    teamEvent: { examId: 'exam-ind', type: 'teams', remoteId: 'wu_besti_001', payload: { id: 'wu_besti_001', name: 'CCS 名称' } },
  };
  assert.deepEqual(resolveReactionTeamIdentity(individual), { teamName: '吴同心', source: 'CANDIDATE_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...individual, teamEvent: null }), { teamName: '吴同心', source: 'CANDIDATE_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...individual, candidate: { ...individual.candidate, name: '   ' } }), { teamName: 'CCS 名称', source: 'CCS_TEAM_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...individual, candidate: { ...individual.candidate, name: null }, teamEvent: null }), { teamName: 'wu_besti_001', source: 'TEAM_ID' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...individual, candidate: { ...individual.candidate, examNumber: 'other' }, teamEvent: null }), { teamName: 'wu_besti_001', source: 'TEAM_ID' });
});

test('explicit TEAM contests display teamName and never fall back to personal candidate name', () => {
  const teamContest = {
    examId: 'exam-team',
    teamId: 'team_001',
    contestType: 'TEAM' as const,
    candidate: { examId: 'exam-team', examNumber: 'team_001', name: '队员姓名', teamName: '  星辰队  ' },
    teamEvent: { examId: 'exam-team', type: 'teams', remoteId: 'team_001', payload: { id: 'team_001', name: 'CCS 队名' } },
  };
  assert.deepEqual(resolveReactionTeamIdentity(teamContest), { teamName: '星辰队', source: 'CANDIDATE_TEAM_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...teamContest, candidate: { ...teamContest.candidate, teamName: null } }), { teamName: 'CCS 队名', source: 'CCS_TEAM_NAME' });
  assert.deepEqual(resolveReactionTeamIdentity({ ...teamContest, candidate: { ...teamContest.candidate, teamName: ' ' }, teamEvent: null }), { teamName: 'team_001', source: 'TEAM_ID' });
});
