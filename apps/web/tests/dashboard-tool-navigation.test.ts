import assert from 'node:assert/strict';
import test from 'node:test';
import { liveManagementHref } from '../src/components/contest-live-navigation';
import { systemReturnLink } from '../src/components/system-settings-sections';

test('live and display lists keep their filters through links, tabs and the display settings shortcut', () => {
  const query = '资格赛 & 第 2 场', examId = 'exam-1';
  const list = '/dashboard/live/displays?' + new URLSearchParams({ q: query });
  const display = liveManagementHref('displays', { examId, query });
  const settings = new URL(liveManagementHref('contests', { examId, query, fromDisplay: true, tab: 'settings' }), 'https://example.org');
  const nextTab = new URL(liveManagementHref('contests', {
    examId, query: settings.searchParams.get('q')!, fromDisplay: settings.searchParams.get('from') === 'display', tab: 'media',
  }), settings.origin);
  assert.equal(nextTab.searchParams.get('from'), 'display');
  assert.equal(nextTab.searchParams.get('tab'), 'media');
  assert.equal(liveManagementHref('displays', { examId, query: nextTab.searchParams.get('q')! }), display);
  assert.equal(liveManagementHref('displays', { query }), list);
  assert.equal(liveManagementHref('contests'), '/dashboard/live/contests');
  assert.equal(liveManagementHref('displays'), '/dashboard/live/displays');
});

test('system settings returns to the originating tool or exam and rejects invalid source paths', () => {
  assert.equal(systemReturnLink('relay', null)?.href, '/dashboard/live');
  assert.equal(systemReturnLink('reaction', 'exam-123')?.href, '/dashboard/exams/exam-123/reactions#reaction-ccs-setup');
  for (const examId of [null, '', '..', '../users', '/dashboard/users', 'https://outside.example/']) {
    assert.equal(systemReturnLink('reaction', examId), null);
  }
  assert.equal(systemReturnLink('https://outside.example/', null), null);
  assert.equal(systemReturnLink(null, null), null);
});
