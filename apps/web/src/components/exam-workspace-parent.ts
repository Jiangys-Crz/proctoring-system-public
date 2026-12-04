type Section = 'overview' | 'status' | 'monitor' | 'settings' | 'settings-child' | 'history' | 'results';

export function examWorkspaceParent(examId: string, section: Section, canManage: boolean, from?: string | null) {
  const base = '/dashboard/exams/' + encodeURIComponent(examId);
  if (section === 'overview' || from === 'exam-list' || (!canManage && section === 'status')) {
    return { href: '/dashboard/exams', label: '返回考试列表' };
  }
  if (!canManage || (section !== 'status' && (from === 'status' || from === 'status-list')) || (section === 'history' && from !== 'overview')) {
    return { href: base + '/status' + (from === 'status-list' ? '?from=exam-list' : ''), label: '返回考生状态' };
  }
  if (section === 'settings-child' && from !== 'overview') {
    return { href: base + '/settings', label: '返回考试设置' };
  }
  return { href: base, label: '返回考试详情' };
}

export function recordingParent(examId: string, roomId: string | null, candidateId: string | null, from: string | null) {
  if (!roomId && !candidateId) return null;
  const query = new URLSearchParams();
  if (candidateId && roomId) query.set('roomId', roomId);
  if (from === 'overview' || from === 'status' || from === 'status-list' || from === 'exam-list') query.set('from', from);
  const path = '/dashboard/exams/' + encodeURIComponent(examId) + '/recordings';
  return { href: query.size ? path + '?' + query : path, label: candidateId && roomId ? '返回考生录像列表' : '返回考室录像列表' };
}
