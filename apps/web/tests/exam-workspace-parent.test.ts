import assert from 'node:assert/strict';
import test from 'node:test';
import { examMonitorGroups, examSettingsGroups } from '../src/components/exam-monitor-menu';
import { examWorkspaceParent, recordingParent } from '../src/components/exam-workspace-parent';

const id = 'exam-1';
const base = '/dashboard/exams/' + id;
const list = '/dashboard/exams';

test('exam list shortcuts, settings branches and restricted proctors return to an accessible parent', () => {
  assert.equal(examWorkspaceParent(id, 'overview', true).href, list);
  assert.equal(examWorkspaceParent(id, 'settings', true, 'exam-list').href, list);
  assert.equal(examWorkspaceParent(id, 'settings', true).href, base);
  assert.equal(examWorkspaceParent(id, 'settings-child', true).href, base + '/settings');
  assert.equal(examWorkspaceParent(id, 'status', false).href, list);
  assert.equal(examWorkspaceParent(id, 'monitor', false, 'overview').href, base + '/status');
  const rooms = examSettingsGroups({ base, browser: false, fromOverview: true }).flatMap(group => group.items).find(item => item.id === 'rooms');
  const from = new URL(rooms!.href!, 'http://localhost').searchParams.get('from');
  assert.equal(examWorkspaceParent(id, 'settings-child', true, from).href, base);
});

test('history and Reaction reached through status retain the exams list as the next parent', () => {
  const links = examMonitorGroups({ base, current: 'status', canManage: true, fromExamList: true }).flatMap(group => group.items);
  for (const page of ['recordings', 'proctor-records', 'reactions']) {
    const href = links.find(item => item.id === page)!.href!;
    const from = new URL(href, 'http://localhost').searchParams.get('from');
    const parent = new URL(examWorkspaceParent(id, page === 'reactions' ? 'results' : 'history', true, from).href, 'http://localhost');
    assert.equal(parent.pathname, base + '/status');
    assert.equal(examWorkspaceParent(id, 'status', true, parent.searchParams.get('from')).href, list);
  }
});

test('a recording deep link steps up through its own room and exam', () => {
  const candidateParent = recordingParent(id, 'room & 1', 'candidate', 'overview')!;
  const room = new URL(candidateParent.href, 'http://localhost');
  assert.equal(room.pathname, base + '/recordings');
  assert.equal(room.searchParams.get('roomId'), 'room & 1');
  assert.equal(room.searchParams.has('candidateId'), false);
  const rooms = new URL(recordingParent(id, room.searchParams.get('roomId'), null, room.searchParams.get('from'))!.href, room);
  assert.equal(rooms.searchParams.has('roomId'), false);
  assert.equal(recordingParent(id, null, null, rooms.searchParams.get('from')), null);
  assert.equal(examWorkspaceParent(id, 'history', true, rooms.searchParams.get('from')).href, base);
  assert.equal(recordingParent(id, null, 'candidate', '//outside.example')!.href, base + '/recordings');
});
