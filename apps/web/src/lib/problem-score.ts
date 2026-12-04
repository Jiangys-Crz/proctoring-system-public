type ProblemScoreSource = { score?: unknown; config?: Record<string, unknown> | null };
type ScoreRow = { id?: number; score?: number };
type ProblemSubtask = ScoreRow & { type?: 'sum' | 'min' | 'max'; cases: ScoreRow[] };

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const byId = (a: ScoreRow, b: ScoreRow) => Number(a.id) - Number(b.id);
const explicit = (row: ScoreRow) => typeof row.score === 'number' && Number.isSafeInteger(row.score) && row.score > 0 ? row.score : 0;
const hasNumericScore = (value: unknown) => value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
const isScoreRow = (value: unknown): value is ScoreRow => Boolean(value && typeof value === 'object' && !Array.isArray(value)
  && hasNumericScore((value as ScoreRow).score));

// Match the score assignment Hydro applies in normalizeSubtasks. It gives
// remainder points to the last unscored entries in normalized ID order.
function distribute(rows: ScoreRow[], total: number) {
  const assigned = rows.map(explicit);
  const missing = assigned.filter(score => !score).length;
  if (!missing) return assigned;
  const remaining = Math.max(total - sum(assigned), 0);
  const base = Math.floor(remaining / missing);
  let withoutExtra = missing - remaining % missing;
  return assigned.map(score => score || (withoutExtra-- > 0 ? base : base + 1));
}

function caseConfiguredScore(config: NonNullable<ProblemScoreSource['config']>): number | null {
  if (String(config.type || '').toLowerCase() === 'objective') return null;
  const groups = Array.isArray(config.cases) && config.cases.length ? [{ type: 'sum', cases: config.cases }] : config.subtasks;
  if (!Array.isArray(groups) || !groups.length || !groups.every(group => isScoreRow(group)
    && Array.isArray((group as ProblemSubtask).cases) && (group as ProblemSubtask).cases.length
    && (group as ProblemSubtask).cases.every(isScoreRow))) return null;
  const subtasks = [...groups] as ProblemSubtask[];
  subtasks.sort(byId);
  const weights = distribute(subtasks, 100);
  return sum(subtasks.map((subtask, index) => {
    const weight = weights[index];
    const cases = [...subtask.cases].sort(byId);
    if (subtask.type === 'sum') return sum(distribute(cases, weight));
    const points = cases.map(row => explicit(row) || weight);
    if (subtask.type === 'max') {
      // A maximum equal to the subtask weight finishes the remaining cases.
      let maximum = 0;
      for (const score of points) {
        if (maximum === weight) break;
        maximum = Math.max(maximum, score);
      }
      return maximum;
    }
    return points.reduce((minimum, score) => Math.min(minimum, score), weight);
  }));
}

function nonNegativeNumber(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function configuredFullScore(problem: ProblemScoreSource): number | null {
  const config = problem.config || {};
  if (String(config.type || '').toLowerCase() === 'objective' && config.answers && typeof config.answers === 'object') {
    const total = Object.values(config.answers).reduce<number>((sum, answer) => {
      if (Array.isArray(answer)) return sum + (nonNegativeNumber(answer[1]) ?? 0);
      if (answer && typeof answer === 'object') {
        // Large alternative-answer maps must not become thousands of
        // function arguments (or several temporary score arrays).
        let maximum = 0;
        for (const value of Object.values(answer)) {
          const score = nonNegativeNumber(value);
          if (score !== null && score > maximum) maximum = score;
        }
        return sum + maximum;
      }
      return sum;
    }, 0);
    if (total > 0) return total;
  }
  if (Array.isArray(config.subtasks) && config.subtasks.length) {
    const scores = config.subtasks.map(subtask => subtask && typeof subtask === 'object'
      ? nonNegativeNumber(subtask.score) : null);
    if (scores.every((score): score is number => score !== null)) {
      const total = scores.reduce((sum, score) => sum + score, 0);
      if (total > 0) return total;
    }
  }
  return nonNegativeNumber(config.score) || nonNegativeNumber(problem.score) || null;
}

export function problemFullScore(problem: ProblemScoreSource): number | null {
  // Public DTOs and legacy metadata may omit case arrays. Keep their
  // previously configured or reported maximum as the fallback.
  return (problem.config && caseConfiguredScore(problem.config)) ?? configuredFullScore(problem);
}
