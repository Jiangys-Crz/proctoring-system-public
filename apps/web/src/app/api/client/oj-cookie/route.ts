import { createHash } from 'node:crypto';
import { acquireOjLoginSlot, awaitOjLoginProof, latestOjLoginRetryId, OjLoginAttemptError } from '@/lib/oj-login-admission';
import { isRequestAdmissionError } from '@/lib/request-admission';
import { z } from 'zod';
import { browserExamPlatformName, isBrowserExam } from '@cwnupaa/proctor-shared';
import { prisma } from '@/lib/db';
import { verifyClientTokenForSession } from '@/lib/client-auth';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { createAlertOnce } from '@/lib/alert-dedup';
import { withSessionWrite, SessionWriteQueueError } from '@/lib/session-write';
import { loginNovaJudge, novaJudgeContestUrl, NovaJudgeConnectionError } from '@/lib/novajudge';
import { candidateLoginError, effectiveEnd } from '@/lib/contest-rules';
import { hydroBrowserTarget, HydroBrowserConnectionError, loginHydroBrowser } from '@/lib/hydro-browser';
import { getHydroSettings } from '@/lib/settings';

const TicketRequestSchema = z.object({
  sessionId: z.string().min(1),
  attemptId: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/).optional(),
  retryId: z.string().min(1).max(128).nullable().optional(),
});

const readSession = (id: string) => prisma.clientSession.findUnique({ where: { id }, include: { exam: true, candidate: true } });
type LoginSession = NonNullable<Awaited<ReturnType<typeof readSession>>>;

function mayLogin(request: Request, session: LoginSession | null): session is LoginSession {
  return Boolean(session?.approvedAt && session.candidate.examId === session.examId && ['APPROVED', 'IN_EXAM'].includes(session.status) && !session.lockdown
    && session.candidate.status !== 'FINISHED' && verifyClientTokenForSession(request, session, 'DESKTOP')
    && isBrowserExam(session.exam.platform) && !candidateLoginError(session.exam, session.candidate.startedAt || session.startedAt,
      new Date(), false, session.candidate.lateStartAllowedAt));
}

function credentialIdentity(session: LoginSession) {
  const { id, desktopTokenHash, exam, candidate } = session;
  return createHash('sha256').update(JSON.stringify([id, session.examId, session.candidateId, desktopTokenHash, exam.platform, exam.platformBaseUrl,
    exam.platformContestId, exam.hydroBrowserApiKey, exam.novaJudgeApiKey, candidate.examNumber, candidate.password])).digest('hex');
}

export async function POST(request: Request) {
  try {
    const input = await parseBody(request, TicketRequestSchema, 16 * 1024);
    const selectedSession = await readSession(input.sessionId);
    if (!selectedSession || selectedSession.candidate.examId !== selectedSession.examId) return fail('客户端会话不存在', 404);
    if (!verifyClientTokenForSession(request, selectedSession, 'DESKTOP')) return fail('客户端会话令牌无效或已过期', 401);
    if (!selectedSession.approvedAt || !['APPROVED', 'IN_EXAM'].includes(selectedSession.status)) return fail('当前会话尚未通过审核或已被锁定', 403);
    if (selectedSession.lockdown || new Date() >= effectiveEnd(selectedSession.exam, selectedSession.candidate.startedAt || selectedSession.startedAt)) return fail('考试已结束或当前会话已锁定', 403);

    if (!isBrowserExam(selectedSession.exam.platform)) return ok({});
    if (request.signal.aborted) return fail('请求已取消，请重试', 408);
    const session = selectedSession;
    const loginError = candidateLoginError(session.exam, session.candidate.startedAt || session.startedAt,
      new Date(), false, session.candidate.lateStartAllowedAt);
    if (loginError) return fail(loginError, 403);
    if (!mayLogin(request, session)) return fail('会话状态已变化，请重新连接', 403);
    const retryId = await latestOjLoginRetryId(session);
    if (input.retryId !== undefined && input.retryId !== retryId) return fail('监考已请求重新登录，请稍后重试', 409);
    const identity = credentialIdentity(session);
    const attemptId = JSON.stringify([identity, retryId, input.attemptId || null]);
    const platformName = browserExamPlatformName(session.exam.platform);
    const currentSession = async () => {
      const live = await readSession(session.id);
      if (!mayLogin(request, live) || credentialIdentity(live) !== identity) {
        throw new OjLoginAttemptError(`会话状态已变化，无法登录 ${platformName}`, 403);
      }
      if (await latestOjLoginRetryId(live) !== retryId) throw new OjLoginAttemptError('监考已请求重新登录，请稍后重试');
      return live;
    };
    const recordFailure = async (error: unknown) => {
      if (request.signal.aborted) return;
      try { await currentSession(); }
      catch (stateError) { if (stateError instanceof OjLoginAttemptError) return; throw stateError; }
      await withSessionWrite(session.id, async tx => {
        const current = await tx.clientSession.findUnique({ where: { id: session.id }, include: { candidate: true, exam: true } });
        if (!mayLogin(request, current) || credentialIdentity(current) !== identity) return;
        await createAlertOnce(tx, { examId: current.examId, candidateId: current.candidateId,
          sessionId: current.id, type: 'OJ_LOGIN_FAILED', severity: 4, message: toErrorMessage(error) });
      }, { signal: request.signal });
    };
    try {
      const target = session.exam.platform === 'HYDRO_BROWSER'
        ? hydroBrowserTarget(session.exam.platformBaseUrl, session.exam.platformContestId)
        : null;
      // Hydro resolves the root URL's domain from its host or the default
      // system domain. Explicit /d/... aliases must share the account lock.
      const contestUrl = target ? `${target.origin}/contest/${target.contestId}` : novaJudgeContestUrl(session.exam);
      const account = JSON.stringify([session.exam.platform, contestUrl, session.candidate.examNumber.toLowerCase()]);
      const { proof, isCurrent } = await awaitOjLoginProof(account, attemptId, request.signal, async queueSignal => {
        const release = await acquireOjLoginSlot(queueSignal);
        try {
          const live = await currentSession();
          if (queueSignal.aborted) throw new OjLoginAttemptError('请求已取消，请重试', 408);
          if (live.exam.platform !== 'HYDRO_BROWSER') return await loginNovaJudge(live.exam, live.candidate);
          const connection = await getHydroSettings();
          if (queueSignal.aborted) throw new OjLoginAttemptError('请求已取消，请重试', 408);
          return await loginHydroBrowser(live.exam, live.candidate, connection);
        } finally { release(); }
      }, Boolean(input.attemptId));
      // Access credentials are only released to the same current desktop and
      // are discarded if another authorized attempt superseded this one.
      const current = await currentSession();
      if (request.signal.aborted) return fail('请求已取消，请重试', 408);
      if (!isCurrent()) return fail('该登录请求已被更新的请求替换', 409);
      return ok({ ...proof, attemptId: input.attemptId, retryId, ...(proof.platform === 'HYDRO_BROWSER' ? {
        expiresAt: effectiveEnd(current.exam, current.candidate.startedAt || current.startedAt).toISOString(),
      } : {}) }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (error instanceof OjLoginAttemptError || error instanceof SessionWriteQueueError || isRequestAdmissionError(error)) return fail(error.message, error.status);
      await recordFailure(error).catch(auditError => console.error('Failed to record browser exam login failure', auditError));
      return Response.json({ ok: false, code: error instanceof NovaJudgeConnectionError || error instanceof HydroBrowserConnectionError ? 'OJ_LOGIN_TEMPORARY' : 'OJ_LOGIN_REJECTED', message: toErrorMessage(error) }, {
        status: 502, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
      });
    }
  } catch (error) {
    if (error instanceof SessionWriteQueueError || isRequestAdmissionError(error)) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
