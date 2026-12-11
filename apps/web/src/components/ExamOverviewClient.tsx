'use client';

import { formatContestDateTime as dateTime, formatScore, ServerClock } from '@cwnupaa/proctor-shared';

import { browserExamPlatformName, isBrowserExam, type ExamPlatform } from '@cwnupaa/proctor-shared';

import Link from 'next/link';
import { DashboardBackLink } from './DashboardBackLink';
import { examWorkspaceParent } from './exam-workspace-parent';
import styles from './ExamWorkspaceNavigation.module.css';
import { ExamSectionMenu, type ExamMenuGroup } from './ExamSectionMenu';
import { examMonitorGroups, examSettingsGroups } from './exam-monitor-menu';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import {
  BarChart3, CalendarClock, Clock3, CopyCheck, Download, FileCheck, FileText, Flag, List, LoaderCircle,
  PanelLeftOpen, Trophy, Users, X
} from 'lucide-react';
import { MarkdownContent } from './MarkdownComposer';
import { api } from './api';
import { startVisiblePolling } from './monitor-polling';
import { ExamSubmissionsPanel } from './ExamSubmissionsPanel';
import { ExamLeaderboardCellSubmissions } from './ExamLeaderboardCellSubmissions';
import { problemTypeLabel } from '@cwnupaa/proctor-shared';
import { LeaderboardTable, type LeaderboardProblemSelection } from '@cwnupaa/proctor-shared/leaderboard-table';
import type { LeaderboardData } from '@cwnupaa/proctor-shared/leaderboard';

type Rule = 'GPLT' | 'XCPC' | 'LANQIAO' | 'ACM' | 'OI' | 'IOI' | 'KS';
type View = 'details' | 'problems' | 'leaderboard' | 'submissions';
const viewTitles: Record<View, string> = { details: '考试说明', problems: '题目列表', leaderboard: '排行榜', submissions: '所有提交' };
type Problem = { id: string; order: number; label?: string | null; sourceDeleted?: boolean; hydroProblemId: string; title: string; problemType: string; score: number };
type Overview = {
  serverNow: string;
  exam: {
    platform: ExamPlatform; platformBaseUrl: string; platformContestId: string; id: string; examCode: string; name: string; rules: string; contestRule: Rule; contestType: 'INDIVIDUAL' | 'TEAM';
    startAt: string; latestStartAt: string; endAt: string; durationMinutes: number; flexible: boolean;
    problems: Problem[]; participantCount: number; submissionCount: number;
  };
  leaderboard?: LeaderboardData;
  canManage: boolean;
};
const ruleLabels: Record<Rule, string> = { GPLT: 'GPLT', XCPC: 'XCPC', LANQIAO: 'LANQIAO', ACM: 'XCPC', OI: 'OI', IOI: 'IOI', KS: 'KS' };

function problemLabel(order: number) {
  let value = order + 1, result = '';
  while (value > 0) { value -= 1; result = String.fromCharCode(65 + value % 26) + result; value = Math.floor(value / 26); }
  return result;
}

function durationLabel(minutes: number) {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', rest ? `${rest} 分钟` : ''].filter(Boolean).join(' ') || '0 分钟';
}

function countdown(value: number) {
  const seconds = Math.max(0, Math.floor(value / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function statusFor(startAt: string, endAt: string, now: number) {
  if (now < +new Date(startAt)) return { text: '马上开始', tone: 'upcoming' };
  if (now < +new Date(endAt)) return { text: '进行中', tone: 'running' };
  return { text: '已结束', tone: 'ended' };
}

function ResultsWorkspace({ parent, examName, groups, view, children }: {
  parent: ReturnType<typeof examWorkspaceParent>; examName?: string; groups: ExamMenuGroup[]; view: View; children: ReactNode;
}) {
  const [compact, setCompact] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const drawerId = useId();
  useEffect(() => {
    const media = window.matchMedia('(max-width: 900px)');
    const update = () => {
      if (!media.matches) {
        drawer.current?.close();
        setDrawerOpen(false);
      }
      setCompact(media.matches);
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const navigation = <>
    <div className={styles.resultsNavHeader}>
      <DashboardBackLink href={parent.href}>{parent.label}</DashboardBackLink>
      {compact && <button type="button" className={styles.drawerClose} aria-label="关闭考试导航" onClick={() => drawer.current?.close()}><X size={18} /></button>}
      {examName && <strong className={styles.resultsExamName}>{examName}</strong>}
    </div>
    <ExamSectionMenu label="考试功能导航" groups={groups} compact />
  </>;
  return <div className={`exam-workspace-page ${styles.overviewWorkspace}`}>
    <div className={`exam-workspace-content ${styles.resultsLayout}`}>
      {compact ? <>
        <button type="button" className={styles.drawerTrigger} aria-label="打开考试导航" aria-haspopup="dialog"
          aria-expanded={drawerOpen} aria-controls={drawerId} onClick={() => { drawer.current?.showModal(); setDrawerOpen(true); }}>
          <PanelLeftOpen size={17} aria-hidden="true" />考试导航
        </button>
        <dialog ref={drawer} id={drawerId} className={styles.resultsDrawer} aria-label="考试导航" onClose={() => setDrawerOpen(false)}
          onClick={event => {
            if (event.target === event.currentTarget || (event.target instanceof Element && event.target.closest('a[href]'))) drawer.current?.close();
          }}>
          <div className={styles.drawerContent}>{navigation}</div>
        </dialog>
      </> : <aside className={styles.resultsSidebar} aria-label="考试导航">{navigation}</aside>}
      <main className={styles.resultsContent} aria-label={viewTitles[view]}>{children}</main>
    </div>
  </div>;
}

export function ExamOverviewClient({ examId, initialCanManage, canViewProctorRecords = false, initialView = 'details', fullScreen = false }: { examId: string; initialCanManage: boolean; canViewProctorRecords?: boolean; initialView?: View; fullScreen?: boolean }) {
  const [data, setData] = useState<(Overview & { timePoint: number | null }) | null>(null);
  const [cellHistory, setCellHistory] = useState<Omit<ComponentProps<typeof ExamLeaderboardCellSubmissions>, 'onClose'> | null>(null);
  const closeCellHistory = useCallback(() => setCellHistory(null), []);
  const loadedTimePoint = data?.timePoint ?? null;
  const selectCell = useCallback(({ row, problem, scope }: LeaderboardProblemSelection) => {
    if (!row.historyCandidateId) return;
    setCellHistory({ examId, candidateId: row.historyCandidateId, scope, displayName: row.displayName || row.username,
      problemId: problem.id, problemTitle: `${problem.label} · ${problem.title}`, timePoint: loadedTimePoint });
  }, [examId, loadedTimePoint]);
  const view = initialView;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportingPapers, setExportingPapers] = useState(false);
  const clock = useMemo(() => new ServerClock(), [examId]);
  const [now, setNow] = useState(Number.NaN);
  const leaderboardTimePoint = useRef<number | null>(null);
  const boardPoller = useRef<ReturnType<typeof startVisiblePolling> | null>(null);
  function refreshBoard(timePoint?: number | null) {
    if (timePoint !== undefined) leaderboardTimePoint.current = timePoint;
    return boardPoller.current?.refresh();
  }
  const startAt = data?.exam.startAt;
  const endAt = data?.exam.endAt;
  useEffect(() => {
    if (!startAt || !endAt) return;
    const start = Date.parse(startAt), end = Date.parse(endAt);
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const current = clock.now();
      setNow(current);
      const delay = (current < start ? start : end) - current;
      if (delay > 0) timer = setTimeout(tick, Math.min(delay, fullScreen && view !== 'leaderboard' ? 2147483647 : 1000));
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', tick); };
  }, [clock, startAt, endAt, fullScreen, view]);

  useEffect(() => {
    const base = '/api/exams/' + encodeURIComponent(examId) + '/overview';
    setData(null);
    setError('');
    setLoading(true);
    leaderboardTimePoint.current = null;
    const board = view === 'leaderboard';
    const poller = startVisiblePolling(async signal => {
      const selected = leaderboardTimePoint.current;
      try {
        const query = board ? (selected === null ? '' : '?timePoint=' + selected) : '?view=summary';
        const result = await api<Overview>(base + query, { signal });
        if (signal.aborted) return;
        clock.synchronizeClock(result.serverNow);
        const current = clock.now();
        if (!Number.isFinite(current)) throw new Error('无法获取服务器时间');
        setNow(current);
        setData({ ...result, timePoint: selected });
        setError('');
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : '考试详情加载失败');
      } finally { if (!signal.aborted || signal.reason?.name === 'TimeoutError') setLoading(false); }
    }, board ? 2000 : 300_000);
    boardPoller.current = poller;
    return () => { poller.stop(); boardPoller.current = null; };
  }, [clock, examId, view]);

  const canManage = data?.canManage ?? initialCanManage;
  const status = useMemo(() => data ? statusFor(data.exam.startAt, data.exam.endAt, now) : null, [data, now]);
  const latestStartVisible = Boolean(data?.exam.flexible && !['XCPC', 'ACM'].includes(data.exam.contestRule) && +new Date(data.exam.latestStartAt) > +new Date(data.exam.startAt));
  const problems = data?.exam.problems;
  const boardProblems = useMemo(() => problems?.map(problem => ({
    id: problem.id, label: problem.label || problemLabel(problem.order), title: problem.title, score: problem.score
  })) ?? [], [problems]);

  async function exportCodes() {
    setExporting(true); setError('');
    try {
      const response = await fetch(`/api/exams/${examId}/export-code`);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(body?.message || '代码导出失败');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `exam-${data?.exam.examCode || examId}-codes.zip`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : '代码导出失败');
    } finally {
      setExporting(false);
    }
  }

  async function exportPapers() {
    setExportingPapers(true); setError('');
    try {
      const response = await fetch(`/api/exams/${examId}/export-papers`);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(body?.message || '试卷导出失败');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${exam.name}-试卷.zip`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : '试卷导出失败');
    } finally {
      setExportingPapers(false);
    }
  }

  const parent = examWorkspaceParent(examId, fullScreen ? 'results' : 'overview', canManage);
  const back = <DashboardBackLink href={parent.href} className={styles.workspaceBack}>{parent.label}</DashboardBackLink>;
  if (loading || !data || !status) {
    const feedback = loading ? <div className="exam-overview-loading"><LoaderCircle className="spin" size={22} /> 正在加载考试详情…</div> :
      <div className="exam-editor-error" role="alert">{error || '考试不存在或无权访问'}</div>;
    return fullScreen ? <ResultsWorkspace parent={parent} view={view} groups={[]}>{feedback}</ResultsWorkspace> : <div>{back}{feedback}</div>;
  }
  const exam = data.exam;
  const browser = isBrowserExam(exam.platform);
  const platformName = browserExamPlatformName(exam.platform);
  const beginsIn = +new Date(exam.startAt) - now;
  const remaining = +new Date(exam.endAt) - now;
  const countdownTitle = beginsIn > 0 ? '距离考试开始' : remaining > 0 ? '考试剩余时间' : '考试剩余时间';
  const countdownValue = countdown(beginsIn > 0 ? beginsIn : remaining);
  const viewContent = <>
    {browser && view !== 'details' ? <section className="exam-overview-card"><p>本场考试的题目、提交和排行榜由 {platformName} 管理。</p><a className="button" href={`${exam.platformBaseUrl}/contest/${exam.platformContestId}`} target="_blank" rel="noreferrer">打开 {platformName} 比赛</a></section> : null}
    {view === 'details' ? <section className="exam-overview-card exam-description-card">
      <div className="exam-card-heading"><FileText size={19} /><h2>考试说明</h2></div>
      <div className="hydro-markdown exam-description-markdown"><MarkdownContent content={exam.rules || '暂无考试详情'} /></div>
    </section> : null}

    {view === 'problems' && !browser ? <section className="exam-overview-card">
      <div className="exam-card-heading"><List size={19} /><h2>题目列表</h2><span>{exam.problems.length} 道题</span></div>
      <div className="exam-overview-problems">{exam.problems.map(problem => <Link href={`/dashboard/problems/${encodeURIComponent(problem.hydroProblemId)}?examId=${encodeURIComponent(examId)}`} key={problem.id} className="exam-overview-problem"><span>{(problem.label || problemLabel(problem.order))}</span><div><strong>{problem.title}</strong><small>{problemTypeLabel(problem.problemType)} · {formatScore(problem.score)} 分</small></div><span className="exam-problem-open">查看题目</span></Link>)}{!exam.problems.length ? <div className="exam-overview-empty">暂无题目</div> : null}</div>
    </section> : null}

    {view === 'leaderboard' && !browser && data.leaderboard ? <section className="exam-overview-card">
      <LeaderboardTable key={examId} leaderboard={data.leaderboard} rule={exam.contestRule} isTeam={exam.contestType === 'TEAM'} title={exam.name} startAt={exam.startAt} endAt={exam.endAt} now={now} problems={boardProblems} onRefresh={() => void refreshBoard()} onTimeChange={timePoint => void refreshBoard(timePoint)} onProblemSelect={canManage ? selectCell : undefined} />
      {canManage && cellHistory?.examId === examId && <ExamLeaderboardCellSubmissions
        key={JSON.stringify([cellHistory.candidateId, cellHistory.scope, cellHistory.problemId])} {...cellHistory} onClose={closeCellHistory} />}
    </section> : null}

    {view === 'submissions' && !browser && canManage && <ExamSubmissionsPanel key={examId} examId={examId} total={exam.submissionCount} problems={exam.problems} />}
  </>;

  const base = '/dashboard/exams/' + encodeURIComponent(examId);
  const groups: ExamMenuGroup[] = canManage ? examSettingsGroups({ base, browser, fromOverview: !fullScreen }) : [];
  groups.push(...examMonitorGroups({ base, canManage, fromOverview: !fullScreen, canViewProctorRecords: canManage || canViewProctorRecords }));
  if (canManage) {
    groups.push({ id: 'results', label: '竞赛与成绩', icon: Trophy, items: browser ? [
      { id: 'contest', label: platformName + ' 比赛', icon: Trophy, external: true, href: exam.platformBaseUrl + '/contest/' + exam.platformContestId },
    ] : [
      { id: 'problems', label: '题目列表', icon: List, href: base + '/problems', current: view === 'problems' },
      { id: 'submissions', label: '所有提交', icon: Flag, href: base + '/submissions', current: view === 'submissions' },
      { id: 'leaderboard', label: '排行榜', icon: BarChart3, href: base + '/leaderboard', current: view === 'leaderboard' },
      { id: 'code-check', label: '代码查重', icon: CopyCheck, href: base + '/code-check' },
      ...(exam.contestRule === 'KS' ? [{
        id: 'grading', label: remaining > 0 ? '人工评分（考试结束后开放）' : '人工评分',
        icon: FileCheck, href: base + '/grading', disabled: remaining > 0,
      }] : []),
    ] });
    if (!browser) {
      const hint = remaining > 0 ? '考试结束后可导出' : undefined;
      groups.push({ id: 'exports', label: '资料导出', icon: Download, items: [
        { id: 'papers', label: exportingPapers ? '正在生成试卷…' : '导出试卷', icon: FileText, disabled: exportingPapers || remaining > 0, title: hint, onSelect: () => void exportPapers() },
        { id: 'codes', label: exporting ? '正在导出…' : '导出所有代码', icon: Download, disabled: exporting || remaining > 0, title: hint, onSelect: () => void exportCodes() },
      ] });
    }
  }

  if (fullScreen) return <ResultsWorkspace parent={parent} examName={exam.name} groups={groups} view={view}>
    {error ? <div className="exam-editor-error" role="alert">{error}</div> : null}{viewContent}
  </ResultsWorkspace>;

  return <div className="exam-overview-page">
    {back}
    {error ? <div className="exam-editor-error" role="alert">{error}</div> : null}
    <div className={styles.overviewLayout}>
      <header className="exam-overview-hero">
          <div className="exam-overview-title"><span>考试编号 #{exam.examCode}</span><h1>{exam.name}</h1></div>
          <div className="exam-overview-meta">
            <span className={`exam-status-badge ${status.tone}`}>{status.text}</span>
            <span className="exam-rule-badge"><Trophy size={17} />{browser ? platformName : ruleLabels[exam.contestRule]}</span>
            <span><CalendarClock size={17} />开始于 {dateTime(exam.startAt)}</span>
            {latestStartVisible ? <span><CalendarClock size={17} />最晚开始 {dateTime(exam.latestStartAt)}</span> : null}
            <span><Clock3 size={17} />{durationLabel(exam.durationMinutes)}</span>
            <span><Clock3 size={17} />{countdownTitle} {countdownValue}</span>
            <span><Users size={17} />{exam.participantCount} 人</span>
          </div>
      </header>
      <main className="exam-overview-main">{viewContent}</main>

      <aside className={styles.actionPanel}>
        <h2 className={styles.menuTitle}>考试导航</h2>
        <ExamSectionMenu label="考试详情操作" groups={groups} />
        <details className={styles.facts}><summary>考试信息</summary>
        <dl className="exam-overview-facts">
          <div><dt>状态</dt><dd>{status.text}</dd></div><div><dt>{countdownTitle}</dt><dd>{countdownValue}</dd></div><div><dt>规则</dt><dd>{browser ? platformName : ruleLabels[exam.contestRule]}</dd></div>{canManage && !browser ? <div><dt>题目</dt><dd>{exam.problems.length}</dd></div> : null}<div><dt>开始于</dt><dd>{dateTime(exam.startAt)}</dd></div>{latestStartVisible ? <div><dt>最晚开始</dt><dd>{dateTime(exam.latestStartAt)}</dd></div> : null}<div><dt>结束于</dt><dd>{dateTime(exam.endAt)}</dd></div><div><dt>持续时间</dt><dd>{durationLabel(exam.durationMinutes)}</dd></div><div><dt>参与人数</dt><dd>{exam.participantCount}</dd></div>
        </dl></details>
      </aside>
    </div>
  </div>;
}
