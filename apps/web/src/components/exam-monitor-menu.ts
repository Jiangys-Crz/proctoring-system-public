import {
  Bell, BookOpen, Building2, ClipboardCheck, FileClock, Film, Folder, Globe,
  ListChecks, MessagesSquare, Monitor, Pencil, Printer, Settings, Shield, Users, Video, type LucideIcon,
} from 'lucide-react';
import type { ExamMenuGroup } from './ExamSectionMenu';

export type MonitorMenuOptions = {
  base: string;
  canManage: boolean;
  current?: string;
  fromOverview?: boolean;
  fromExamList?: boolean;
  canViewProctorRecords?: boolean;
  loginCount?: number;
  printCount?: number;
  alertCount?: number;
  onAlerts?: () => void;
  alertsOpen?: boolean;
};

export function examMonitorGroups({
  base, canManage, current, fromOverview, fromExamList, canViewProctorRecords = true, loginCount, printCount, alertCount, onAlerts, alertsOpen,
}: MonitorMenuOptions): ExamMenuGroup[] {
  function page(id: string, label: string, icon: LucideIcon, count?: number) {
    const source = current === 'status' && id !== 'status' ? (fromExamList ? '?from=status-list' : '?from=status') :
      fromOverview && (id === 'recordings' || id === 'proctor-records') ? '?from=overview' : '';
    return { id, label, icon, href: base + '/' + id + source, current: current === id, count };
  }
  return [
    { id: 'live-monitor', label: '现场监考', icon: Video, items: [
      page('status', '考生状态', Users),
      page('monitor', '视频监考', Video),
      ...(onAlerts ? [{ id: 'alerts', label: '异常提醒', icon: Bell, onSelect: onAlerts, count: alertCount, expanded: alertsOpen, controls: 'exam-monitor-alerts' }] : []),
      ...(canManage ? [page('screen', '屏幕控制', Monitor)] : []),
    ] },
    { id: 'admission', label: '入场审核', icon: Shield, items: [
      page('login', '登录请求', ClipboardCheck, loginCount),
      page('login-restrictions', '登录限制', Shield),
    ] },
    { id: 'services', label: '考务服务', icon: ListChecks, items: [
      page('qa', '赛时答疑', MessagesSquare),
      page('print', '打印审核', Printer, printCount),
    ] },
    { id: 'history', label: '记录与录像', icon: Folder, items: [
      ...(canViewProctorRecords ? [page('proctor-records', '监考记录', FileClock)] : []),
      page('recordings', '历史录像', Film),
      ...(canManage ? [page('reactions', 'Reaction 录像', Film)] : []),
    ] },
  ];
}

export function examSettingsGroups({ base, browser, current, fromOverview }: {
  base: string; browser: boolean; current?: string; fromOverview?: boolean;
}): ExamMenuGroup[] {
  function page(id: string, label: string, icon: LucideIcon) {
    const href = base + '/settings' + (id === 'base' ? '' : '/' + id + (fromOverview ? '?from=overview' : ''));
    return { id, label, icon, href, current: current === id };
  }
  return [
    { id: 'configuration', label: '考试配置', icon: Settings, items: [
      page('base', '编辑考试', Pencil), page('problems', '题目管理', BookOpen),
      ...(browser ? [page('browser-policy', '浏览器拦截', Shield)] : []),
      page('external-board', '外榜推送', Globe),
    ] },
    { id: 'roster', label: '考室与人员', icon: Building2, items: [
      page('rooms', '考室管理', Building2), page('candidates', '考生管理', Users),
    ] },
  ];
}
