import { useSyncExternalStore } from 'react';
import { Bot, Building2, Database, KeyRound, Laptop, Radio, Server, ShieldCheck } from 'lucide-react';

export const sections = [
  { id: 'live-api-keys', title: '直播 API Key 管理', icon: KeyRound },
  { id: 'organizations', title: '组织管理', icon: Building2 },
  { id: 'ai-interface', title: 'AI 接口管理', icon: Bot },
  { id: 'native-judge', title: '判题机管理', icon: Server },
  { id: 'desktop-releases', title: '客户端发布与安装包管理', icon: Laptop },
  { id: 'contest-event-feed', title: 'NovaJudge Event Feed 凭据', icon: Radio },
  { id: 'external-login', title: '协会官网登录 API 管理', icon: ShieldCheck },
  { id: 'storage', title: '存储设置', icon: Database },
] as const;
export type Section = typeof sections[number]['id'];

function sectionFromHash(): Section {
  const hash = window.location.hash.slice(1);
  if (hash === 'reaction-branding') return 'organizations';
  return sections.find(section => section.id === hash)?.id ?? 'live-api-keys';
}

function onSectionChange(notify: () => void) {
  window.addEventListener('hashchange', notify);
  window.addEventListener('popstate', notify);
  return () => {
    window.removeEventListener('hashchange', notify);
    window.removeEventListener('popstate', notify);
  };
}

export function useSystemSection() {
  return useSyncExternalStore<Section | null>(onSectionChange, sectionFromHash, () => null);
}

export function selectSystemSection(id: Section) {
  if (id === sectionFromHash()) return;
  const oldURL = window.location.href;
  window.history.pushState(window.history.state, '', '#' + id);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
}

export function systemReturnLink(from: string | null, examId: string | null) {
  if (from === 'relay') return { href: '/dashboard/live', label: '返回推流管理' };
  if (from === 'reaction' && examId && /^[a-zA-Z0-9_-]+$/.test(examId)) {
    return { href: `/dashboard/exams/${examId}/reactions#reaction-ccs-setup`, label: '返回 Reaction 录像' };
  }
  return null;
}
