import { problemFullScore as hydroProblemFullScore } from '../../../../hydro-plugin/cwnupaa-proctor-auth/problem-score';

type ProblemScoreSource = Parameters<typeof hydroProblemFullScore>[0];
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

export function problemFullScore(problem: ProblemScoreSource): number | null {
  // Public DTOs and legacy metadata may omit case arrays. Keep their
  // previously configured or reported maximum as the fallback.
  return (problem.config && caseConfiguredScore(problem.config)) ?? hydroProblemFullScore(problem);
}
