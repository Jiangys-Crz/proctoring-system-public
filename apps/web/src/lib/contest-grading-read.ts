import type { ContestSubmission, Prisma } from '@prisma/client';
import { IGNORED_SUBMISSION_STATUS } from './contest-rules';

type GradingSubmission = Pick<ContestSubmission, 'id' | 'candidateId' | 'problemId' | 'status' | 'statusText' |
  'score' | 'manualScore' | 'manualScoreUpdatedAt' | 'lang' | 'code' | 'createdAt'>;

export function gradingSubmissions(tx: Prisma.TransactionClient, examId: string, exam: { startAt: Date; endAt: Date }, now: Date) {
  // Rank narrow keys only. The join reads the code body for the winner of each
  // cell. A pending submission still supersedes an older judged submission.
  return tx.$queryRaw<GradingSubmission[]>`
    SELECT s.id, s.candidateId, s.problemId, s.status, s.statusText, s.score,
           s.manualScore, s.manualScoreUpdatedAt, s.lang, s.code, s.createdAt
    FROM (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY BINARY candidateId, BINARY problemId
        ORDER BY createdAt DESC, BINARY id DESC
      ) AS cellPosition
      FROM ContestSubmission
      WHERE examId = ${examId} AND status <> ${IGNORED_SUBMISSION_STATUS}
        AND createdAt >= ${exam.startAt} AND createdAt < ${exam.endAt} AND createdAt <= ${now}
    ) AS ranked
    INNER JOIN ContestSubmission AS s ON s.id = ranked.id
    WHERE ranked.cellPosition = 1`;
}
