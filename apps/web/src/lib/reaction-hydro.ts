import type { CcsEvent } from './reaction-domain';

export type HydroReactionRecord = {
  id: string;
  username: string;
  problemId: string;
  problemLabel: string;
  status: number;
  createdAt: string;
  judgeAt: string | null;
};

// Hydro's running states (20+) must never end the capture window. A cancelled
// submission (9) is terminal; ignored records (30) are handled as deletions.
export function hydroReactionVerdict(status: number) {
  return ({ 1: 'AC', 2: 'WA', 3: 'TLE', 4: 'MLE', 5: 'OLE', 6: 'RTE', 7: 'CE', 8: 'SE', 9: 'NO', 10: 'FAILED', 11: 'HK', 31: 'FE' } as Record<number, string>)[status] || null;
}

export function hydroReactionEvents(record: HydroReactionRecord): CcsEvent[] {
  if (!record.id || !record.username || !record.problemId || !Number.isFinite(Date.parse(record.createdAt))) throw new Error('REACTION_HYDRO_INVALID_RECORD');
  if (record.status === 30) return [{ type: 'submissions', op: 'delete', data: { id: record.id } }];
  return [
    { type: 'problems', data: { id: record.problemId, label: record.problemLabel } },
    { type: 'submissions', data: { id: record.id, team_id: record.username, problem_id: record.problemId, time: record.createdAt } },
    { type: 'judgements', data: { id: `hydro-${record.id}`, submission_id: record.id, judgement_type_id: hydroReactionVerdict(record.status), end_time: record.judgeAt } },
  ];
}
