import type { Candidate, ContestSubmission, ExamProblem } from '@prisma/client';
import { problemLabel } from './contest-rules';
import { hydroStatusText } from './hydro-status';

type Problem = Pick<ExamProblem, 'id' | 'order' | 'title' | 'score' | 'hydroScore' | 'timeLimitMs' | 'memoryLimitMb'>
  & { label?: string | null; balloonColor?: string | null };
type Submission = Pick<ContestSubmission, 'id' | 'status' | 'statusText' | 'judgeAt' | 'score' | 'manualScore' | 'lang' | 'code' | 'time' | 'memory' | 'createdAt'>;

export class ExternalBoardCredentialError extends Error {}
export class ExternalBoardPayloadError extends Error {}

export const EXTERNAL_BOARD_INCREMENTAL_OVERLAP_MS = 3 * 60_000;
export const EXTERNAL_BOARD_RECONCILE_MS = 15 * 60_000;

/** The receiver's text columns reject NUL. Literal backslash escapes stay intact. */
export function sanitizeExternalBoardText(value: string) {
  return value.replace(/\u0000/g, '');
}

export function serializeExternalBoardPayload(value: unknown) {
  return JSON.stringify(value, (key, item) => {
    if (typeof item !== 'string' || key === 'api_key' || !item.includes('\u0000')) return item;
    if (key === 'username' || key === 'rid' || key === 'problem' || key === 'display_id') {
      throw new ExternalBoardPayloadError('外榜参赛账号、题号或提交编号包含无效字符，请核对来源');
    }
    return sanitizeExternalBoardText(item);
  });
}

/** The last completed and active cutoffs keep the same window throughout retries and restarts. */
export function externalBoardScanSince(startAt: Date, syncedThrough: Date | null, scanUntil: Date) {
  if (!syncedThrough || +scanUntil < +syncedThrough ||
    Math.floor(+syncedThrough / EXTERNAL_BOARD_RECONCILE_MS) !== Math.floor(+scanUntil / EXTERNAL_BOARD_RECONCILE_MS)) return startAt;
  return new Date(Math.max(+startAt, +syncedThrough - EXTERNAL_BOARD_INCREMENTAL_OVERLAP_MS));
}

/** An exam manager may change its endpoint, but cannot export a system secret. */
export function externalBoardFallbackKey(apiBase: string, settings: { apiBase: string; appKey: string }) {
  let trusted = false;
  try {
    const target = new URL(apiBase), configured = new URL(settings.apiBase);
    trusted = ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password
      && target.origin === configured.origin;
  } catch { /* Invalid settings must never authorize a credential transfer. */ }
  if (!trusted) throw new ExternalBoardCredentialError('该外榜地址与系统登录服务不同源，请为本场考试填写专用推送密钥');
  return settings.appKey.trim();
}

export function externalBoardProblem(problem: Problem, includeBalloonColor = false) {
  return {
    display_id: (problem.label || problemLabel(problem.order)), title: problem.title, score: problem.score,
    time_limit: problem.timeLimitMs, memory_limit: problem.memoryLimitMb,
    ...(includeBalloonColor ? { source_problem_id: problem.id, color: problem.balloonColor ?? null } : {}),
  };
}

/** Keep the legacy percentage and send the source fraction for scored boards. */
export function externalBoardSubmission(submission: Submission, problem: Problem, candidate: Pick<Candidate, 'examNumber'>, rule?: string) {
  const ignored = submission.status === 30;
  const zeroScore = ignored || (rule === 'LANQIAO' && [0, 7, 20, 21, 22].includes(submission.status));
  const rawMaxScore = submission.manualScore === null ? problem.hydroScore || 100 : problem.score || 100;
  const rawScore = zeroScore ? 0 : submission.manualScore ?? submission.score;
  const percentage = rawScore * 100 / rawMaxScore;
  return {
    rid: `proctor:${submission.id}`,
    username: candidate.examNumber,
    problem: (problem.label || problemLabel(problem.order)),
    // The existing receiver has no deletion endpoint. CE with zero score is
    // its neutral verdict for best-score/XCPC boards. LANQIAO must distinguish
    // cancellations from a real latest CE, which earns zero points.
    status: ignored ? rule === 'LANQIAO' ? 'Cancelled' : 'Compile Error' : hydroStatusText(submission.statusText, submission.status),
    score: Math.round(Math.max(0, Math.min(100, percentage))),
    ...(rule === 'GPLT' || rule === 'LANQIAO' ? { raw_score: rawScore, raw_max_score: rawMaxScore } : {}),
    language: sanitizeExternalBoardText(submission.lang), code: sanitizeExternalBoardText(submission.code),
    runtime: String(submission.time), memory: String(submission.memory),
    submit_time: new Date(+submission.createdAt + 8 * 3600_000).toISOString().replace('T', ' ').replace('Z', ''),
  };
}

export function externalBoardEndpoint(apiBase: string, eventId: string, kind: 'problems' | 'submissions') {
  const url = new URL(apiBase);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请在比赛设置中填写有效的 CWNUPAA 官网域名');
  }
  return `${url.href.replace(/\/+$/, '')}/external/board/${eventId}/${kind}`;
}
