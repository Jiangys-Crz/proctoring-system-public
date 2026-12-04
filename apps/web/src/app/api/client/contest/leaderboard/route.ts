import { z } from 'zod';
import { calculateLeaderboards } from '@/lib/leaderboards';
import { admittedLeaderboardRequest } from '@/lib/heavy-read-admission';
import { authorizeLeaderboard, readContestLeaderboardData, calculateContestLeaderboard } from '@/lib/contest-leaderboard-data';
import { isLocalContest } from '@/lib/local-contest';
import { effectiveEnd, isScoreboardFrozen, isXcpcScoring } from '@/lib/contest-rules';
import { fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { isRequestAdmissionError } from '@/lib/request-admission';

const LeaderboardQuerySchema = z.object({
  sessionId: z.string().min(1).max(191),
  timePoint: z.number().finite().min(0).max(8.64e15).optional()
});

// Live readers of one immutable scoring snapshot receive the same public JSON.
// Keep the encoded bytes with that snapshot and give each reader its own body.
type Board = ReturnType<typeof calculateContestLeaderboard>;
const liveResponses = new WeakMap<Board, Promise<() => Response>>();
async function encodeLiveBoard(board: Board) {
  const response = ok(board, { headers: { 'Cache-Control': 'private, no-store' } });
  const headers = response.headers;
  const body = await response.blob();
  return () => new Response(body, { headers });
}

async function leaderboard(request: Request) {
  try {
    const input = await parseBody(request, LeaderboardQuerySchema, 8192);
    const authorized = await authorizeLeaderboard(request, input.sessionId);
    if (!authorized.ok) return fail(authorized.message, authorized.status);
    const { exam, startedAt, publicTest } = authorized;
    if (new Date() >= effectiveEnd(exam, startedAt)) return ok({ available: false, rows: [] });
    if (isLocalContest(exam)) {
      if (exam.contestRule === 'KS' || publicTest) return ok({ available: false, rows: [] });
      const now = new Date(input.timePoint === undefined ? Date.now() : Math.min(Date.now(), input.timePoint));
      const emptyBoard = calculateLeaderboards(exam, exam.problems, [], [], now);
      if (!emptyBoard.available) return ok(emptyBoard);
      const data = await readContestLeaderboardData(exam.id, exam);
      if (!data.exam.published) return fail('考试尚未发布', 403);
      if (new Date() >= effectiveEnd(data.exam, startedAt)) return ok({ available: false, rows: [] });
      const board = calculateContestLeaderboard(data, input.timePoint);
      if (input.timePoint !== undefined) return ok(board);
      let response = liveResponses.get(board);
      if (!response) {
        response = encodeLiveBoard(board).catch(error => { liveResponses.delete(board); throw error; });
        liveResponses.set(board, response);
      }
      return (await response)();
    }
    if (isXcpcScoring(exam.contestRule) && isScoreboardFrozen(exam)) return ok({ available: false, frozen: true, rows: [] });
    return ok({ available: false, rows: [] });
  } catch (error) {
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    if (isRequestAdmissionError(error)) {
      const response = fail('排行榜加载繁忙，请稍后重试', 503);
      response.headers.set('Retry-After', '2');
      return response;
    }
    return fail(toErrorMessage(error), 502);
  }
}

export { clientApiPreflight as OPTIONS } from '@/lib/client-api-cors';

export async function POST(request: Request) { return admittedLeaderboardRequest(request, () => leaderboard(request)); }
