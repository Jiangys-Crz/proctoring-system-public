import { XCPC_WRONG_PENALTY_MS, type RankingCandidate, type ScoreRow, type ScoreRecord } from './contest-rules';

type RankRun = ScoreRecord & { judgedAt?: Date | null };
type Team = { username: string; solved: number; penalty: number; cells: Map<string, Cell> };
type Cell = { team: Team; firstAcceptancePoint: number; acceptedAt: number | null; wrong: number };
type Change = { acceptedAt?: number; wrongDelta: number };

// The official scoreboard has already resolved teams, stars and representatives.
// Runs must be in submission order. Chart points use the separately recorded
// judgement time, so an earlier submission may change an already solved cell.
export function xcpcRankHistory(official: ScoreRow[], candidates: RankingCandidate[], isTeam: boolean,
  runs: RankRun[], start: number, intervalMs: number, points: number, accounts: ReadonlyMap<string, { id: string }>, teamCount: number) {
  const byName = new Map<string, Team>();
  const byAccount = new Map<string, Team>();
  for (const row of official) {
    const team: Team = { username: row.username, solved: 0, penalty: 0, cells: new Map() };
    byAccount.set(row.username, team);
    if (isTeam && row.teamName) byName.set(row.teamName, team);
  }
  const tracks = official.slice(0, 4).flatMap(row => {
    const team = accounts.get(row.username);
    return team ? [{ teamId: team.id, team: byAccount.get(row.username)!, values: new Array<number>(points).fill(0) }] : [];
  });
  const teams = new Map(candidates.map(c => [c.id, isTeam && c.teamName ? byName.get(c.teamName) : byAccount.get(c.examNumber)]));
  const changes = new Map<number, Map<Cell, Change>>();
  function changeAt(point: number, cell: Cell) {
    let bucket = changes.get(point);
    if (!bucket) changes.set(point, bucket = new Map());
    let change = bucket.get(cell);
    if (!change) bucket.set(cell, change = { wrongDelta: 0 });
    return change;
  }
  for (const run of runs) {
    // The caller has already projected pending, hidden and frozen results.
    if (run.status === 0 || run.status === 7) continue;
    const submitted = +run.createdAt;
    const visible = run.judgedAt ? Math.max(submitted, +run.judgedAt) : submitted;
    const point = Math.floor((visible - start) / intervalMs) + 1;
    const team = teams.get(run.candidateId);
    if (!team || !Number.isFinite(point) || point >= points) continue;
    let cell = team.cells.get(run.problemId);
    if (!cell) {
      cell = { team, firstAcceptancePoint: points, acceptedAt: null, wrong: 0 };
      team.cells.set(run.problemId, cell);
    }
    if (point >= cell.firstAcceptancePoint) continue;
    const change = changeAt(point, cell);
    if (run.status === 1) {
      change.acceptedAt = submitted - start;
      cell.firstAcceptancePoint = point;
    } else {
      // This rejection counts until an earlier-submitted AC becomes visible.
      change.wrongDelta++;
      if (cell.firstAcceptancePoint < points) changeAt(cell.firstAcceptancePoint, cell).wrongDelta--;
    }
  }
  for (let point = 1; point < points; point++) {
    const bucket = changes.get(point);
    if (bucket) for (const [cell, change] of bucket) {
      if (cell.acceptedAt !== null) cell.team.penalty -= cell.acceptedAt + cell.wrong * XCPC_WRONG_PENALTY_MS;
      cell.wrong += change.wrongDelta;
      if (change.acceptedAt !== undefined) {
        if (cell.acceptedAt === null) cell.team.solved++;
        cell.acceptedAt = change.acceptedAt;
      }
      if (cell.acceptedAt !== null) cell.team.penalty += cell.acceptedAt + cell.wrong * XCPC_WRONG_PENALTY_MS;
    }
    for (const { team, values } of tracks) {
      if (!bucket || !team.solved) { values[point] = values[point - 1]; continue; }
      let position = teamCount;
      for (const other of byAccount.values()) {
        if (other.solved > team.solved || (other.solved === team.solved && (other.penalty < team.penalty
          || (other.penalty === team.penalty && other.username < team.username)))) position--;
      }
      values[point] = position;
    }
  }
  return tracks.map(({ teamId, values }) => ({ teamId, values }));
}
