import { createHash } from 'node:crypto';
import type { Exam } from '@prisma/client';
import { novaJudgeContestId, novaJudgeOrigin, readNovaJudgeArray } from './novajudge';

const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const nonnegative = (value: unknown) => Math.max(0, Number(value) || 0);

function novaBoardWallClock(timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  return (at: number) => {
    const p = Object.fromEntries(formatter.formatToParts(at).map(item => [item.type, item.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  };
}

function novaBoardSubmitDate(value: string, wallTime: (at: number) => number) {
  let date: Date;
  const local = value.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?::(\d{1,3}))?$/);
  if (local) {
    const parts = local.slice(1, 7).map(Number);
    const target = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
    let timestamp = target;
    let interpreted = wallTime(timestamp);
    for (let attempt = 0; attempt < 4 && interpreted !== target; attempt++) {
      timestamp += target - interpreted;
      interpreted = wallTime(timestamp);
    }
    const normalized = new Date(target).toISOString().slice(0, 19).replace('T', ' ');
    if (interpreted !== target || normalized !== value.slice(0, 19)) throw new Error('NovaJudge 提交时间无效或处于时区跳变区间');
    date = new Date(timestamp + Number(local[7] || 0));
  } else {
    date = new Date(value);
    if (!Number.isFinite(+date) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error('NovaJudge 提交时间格式无效');
  }
  return date;
}

export function novaBoardSubmitTime(value: string, timezone = 'Asia/Shanghai') {
  let wallTime: ((at: number) => number) | undefined;
  return novaBoardDisplayTime(novaBoardSubmitDate(value, at => (wallTime ??= novaBoardWallClock(timezone))(at)));
}

function novaBoardDisplayTime(date: Date) {
  return new Date(+date + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
}

function novaBoardColor(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const color = value.trim();
  if (!color) return null;
  if (/^#[0-9a-f]{3}$/i.test(color)) return '#' + [...color.slice(1)].map(digit => digit.repeat(2)).join('');
  // The receiver keeps its previous source color when this optional field is omitted.
  return /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;
}

export function novaBoardProblems(rows: Array<Record<string, unknown>>) {
  const seen = new Set<string>();
  return rows.map(row => {
    const display_id = text(row.displayId), title = text(row.name);
    if (!display_id || !title || seen.has(display_id)) throw new Error('NovaJudge 题目编号或名称无效');
    seen.add(display_id);
    const sourceId = text(row.source_problem_id).trim();
    const color = novaBoardColor(row.color);
    // Both the NovaJudge export and receiver use ms/MB.
    return { display_id, title, score: nonnegative(row.score) || 100,
      ...(sourceId && sourceId.length <= 200 ? { source_problem_id: sourceId } : {}),
      ...(color !== undefined ? { color } : {}),
      time_limit: Math.round(nonnegative(row.time)), memory_limit: nonnegative(row.memory) };
  });
}

export function novaBoardSubmission(row: Record<string, unknown>, problems: ReturnType<typeof novaBoardProblems>, exam: Pick<Exam, 'id'> & { novaJudgeTimezone?: string }) {
  return projectSubmission(row, exam.id, title => {
    const matches = problems.filter(problem => problem.title === title);
    return matches.length === 1 ? matches[0].display_id : null;
  }, () => novaBoardSubmitTime(text(row.submittedAt || row.submit_time), exam.novaJudgeTimezone));
}

function projectSubmission(row: Record<string, unknown>, examId: string, problemId: (title: string) => string | null | undefined,
  submittedAt: () => string) {
  const rid = text(row.rid), username = text(row.username), rawProblem = text(row.problem);
  if (!rid || rid.length > 191 || !username) throw new Error('NovaJudge 提交记录缺少有效的 ID 或比赛账号');
  // The current NovaJudge API returns the problem title, not displayId. Fail on
  // ambiguous titles instead of assigning a submission to the wrong problem.
  const displayId = problemId(rawProblem);
  if (!displayId) throw new Error('NovaJudge 提交记录题目无法唯一匹配，请检查比赛中是否有重名题目');
  return { rid: `novajudge:${examId}:${rid}`, username, problem: displayId,
    status: text(row.status), score: Math.min(100, nonnegative(row.score)),
    language: text(row.language), code: text(row.code), runtime: String(nonnegative(row.runtime)),
    memory: String(nonnegative(row.memory)), submit_time: submittedAt() };
}

type SourceExam = Pick<Exam, 'id' | 'platformBaseUrl' | 'platformContestId' | 'novaJudgeApiKey' | 'novaJudgeTimezone' | 'startAt' | 'endAt'>;
type ExportRows = Awaited<ReturnType<typeof fetchNovaBoardRows>>;
type ExportRead = { promise: Promise<ExportRows>; controller: AbortController; consumers: number };
const runtime = globalThis as typeof globalThis & { novaBoardExportReads?: Map<string, ExportRead> };
const exportReads: Map<string, ExportRead> = runtime.novaBoardExportReads ??= new Map();

function fetchNovaBoardRows(exam: SourceExam, signal: AbortSignal) {
  return Promise.all([readNovaJudgeArray(exam, 'problems', signal), readNovaJudgeArray(exam, 'submissions', signal)]);
}

function readNovaBoardRows(exam: SourceExam, signal: AbortSignal): Promise<ExportRows> {
  const apiKey = exam.novaJudgeApiKey?.trim();
  if (!apiKey) throw new Error('请填写 NovaJudge 外榜接口密钥');
  const key = createHash('sha256').update(JSON.stringify([novaJudgeOrigin(exam.platformBaseUrl), novaJudgeContestId(exam.platformContestId), apiKey])).digest('hex');
  const aborted = () => new Error('读取 NovaJudge 外榜数据失败或超时');
  if (signal.aborted) return Promise.reject(aborted());
  let flight = exportReads.get(key);
  if (!flight) {
    if (exportReads.size >= 12) return fetchNovaBoardRows(exam, signal);
    const controller = new AbortController();
    const entry: ExportRead = { controller, consumers: 0, promise: fetchNovaBoardRows(exam, controller.signal).finally(() => {
      if (exportReads.get(key) === entry) exportReads.delete(key);
      controller.abort();
    }) };
    exportReads.set(key, entry);
    flight = entry;
  }
  const entry = flight;
  entry.consumers++;
  return new Promise((resolve, reject) => {
    let active = true;
    const release = () => {
      if (!active) return false;
      active = false;
      signal.removeEventListener('abort', cancel);
      if (--entry.consumers === 0 && exportReads.get(key) === entry) {
        exportReads.delete(key);
        entry.controller.abort();
      }
      return true;
    };
    const cancel = () => { if (release()) reject(aborted()); };
    signal.addEventListener('abort', cancel, { once: true });
    entry.promise.then(rows => { if (release()) resolve(rows); }, error => { if (release()) reject(error); });
    if (signal.aborted) cancel();
  });
}

export async function readNovaJudgeBoard(exam: SourceExam, signal: AbortSignal, usernames: Set<string>, until: Date, broadcast = false) {
  const [problemRows, submissionRows] = await readNovaBoardRows(exam, signal);
  const problems = novaBoardProblems(problemRows);
  const problemIds = new Map<string, string | null>();
  for (const problem of problems) problemIds.set(problem.title, problemIds.has(problem.title) ? null : problem.display_id);
  let wallTime: ((at: number) => number) | undefined;
  const records = submissionRows.flatMap(row => {
    if (!usernames.has(text(row.username)) || (!broadcast && ['Waiting', 'Running'].includes(text(row.status)))) return [];
    let date!: Date;
    const payload = projectSubmission(row, exam.id, title => problemIds.get(title), () => {
      date = novaBoardSubmitDate(text(row.submittedAt || row.submit_time), at => (wallTime ??= novaBoardWallClock(exam.novaJudgeTimezone))(at));
      return novaBoardDisplayTime(date);
    });
    const submittedAt = broadcast ? +date : Math.floor(+date / 1000) * 1000;
    return submittedAt >= +exam.startAt && submittedAt < +exam.endAt && submittedAt < +until
      ? [{ remoteId: text(row.rid), payload, ...(broadcast ? { broadcastSubmittedAt: date } : {}) }] : [];
  }).sort((a, b) => a.remoteId < b.remoteId ? -1 : Number(a.remoteId > b.remoteId));
  if (new Set(records.map(row => row.remoteId)).size !== records.length) throw new Error('NovaJudge 提交记录 ID 重复');
  return { problems, records };
}
