import { reviewLateAdmission } from '@/lib/late-admission';
import { effectiveEnd } from '@/lib/contest-rules';
import { withSessionWrite, SessionWriteQueueError } from '@/lib/session-write';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { AuthError, requireUser } from '@/lib/auth';
import { canAccessCandidate } from '@/lib/permissions';
import { assertReviewMaterials } from '@/lib/upload-security';
import { LoginFlowError } from '@/lib/room-login-policy';
import { getStorageSettings } from '@/lib/settings';
import type { Prisma } from '@prisma/client';
import { publicClientSession } from '@/lib/client-auth';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { stopTerminalSessionMedia } from '@/lib/session-media-lifecycle';

const ReviewSchema = z.object({
  approved: z.boolean(),
  reason: z.string().optional()
});

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(request);
    const reviewedByName = user.realName || user.nickname || user.username || user.numberId || user.id;
    const { id } = await context.params;
    const input = await parseBody(request, ReviewSchema);
    const loginRequest = await prisma.loginRequest.findUnique({
      where: { id }, select: { candidateId: true, examId: true, status: true, lateAdmission: true },
    });
    if (!loginRequest) return fail('登录请求不存在', 404);
    if (!(await canAccessCandidate(user, loginRequest.candidateId))) return fail('无权审核该考生', 403);
    if (loginRequest.status !== 'REQUESTING') return fail('登录请求已处理或客户端会话已注销，请重新登录', 409);

    if (loginRequest.lateAdmission) {
      return ok(await reviewLateAdmission(id, loginRequest.candidateId, input.approved, input.reason, user.id, reviewedByName));
    }

    const boundSession = await prisma.clientSession.findFirst({ where: { loginRequestId: id },
      orderBy: { createdAt: 'desc' }, select: { id: true, isHistoricalCopy: true } });
    if (!boundSession) return fail('登录请求没有有效客户端会话，请重新登录', 409);
    const requirePending = async (tx: Prisma.TransactionClient) => {
      // withSessionWrite already took the session row lock.
      await tx.$queryRaw`SELECT id FROM Candidate WHERE id = ${loginRequest.candidateId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM LoginRequest WHERE id = ${id} FOR UPDATE`;
      const current = await tx.loginRequest.findUnique({ where: { id }, select: { status: true } });
      if (current?.status !== 'REQUESTING') throw new LoginFlowError('登录请求已处理或客户端会话已注销，请重新登录', 409);
      const session = await tx.clientSession.findUnique({ where: { id: boundSession.id }, include: {
        candidate: { select: { startedAt: true, status: true, abnormal: true } },
        exam: { select: { startAt: true, latestStartAt: true, endAt: true, contestRule: true, durationMinutes: true, flexible: true } },
      } });
      if (!session || session.revokedAt || (session.status !== 'WAITING_REVIEW' && !(session.status === 'LOCKED' && session.lockdown && !session.approvedAt)) || session.candidate.status === 'FINISHED' || effectiveEnd(session.exam, session.candidate.startedAt || session.startedAt) <= new Date()) throw new LoginFlowError('登录请求已处理或客户端会话已注销，请重新登录', 409);
      return session;
    };

    if (!input.approved) {
      const rejected = await withSessionWrite(boundSession.id, async (tx) => {
        await requirePending(tx);
        const linked = await tx.clientSession.findMany({ where: { loginRequestId: id }, select: { id: true } });
        const updated = await tx.loginRequest.update({
          where: { id },
          data: {
            status: 'REJECTED',
            rejectReason: input.reason || '监考老师未通过登录审核',
            reviewedById: user.id,
            reviewedByName,
            reviewMode: 'MANUAL',
            reviewedAt: new Date()
          }
        });
        await tx.candidate.updateMany({
          where: { id: loginRequest.candidateId },
          data: { status: 'REJECTED' }
        });
        await tx.clientSession.updateMany({
          where: { loginRequestId: id },
          data: { status: 'FINISHED', endedAt: new Date(), revokedAt: new Date(), desktopTokenHash: null, miniProgramTokenHash: null, lockdown: false, lockdownReason: null }
        });
        return { updated, sessionIds: linked.map(item => item.id) };
      }, { signal: request.signal });
      await stopTerminalSessionMedia(rejected.sessionIds);
      return ok(rejected.updated);
    }

    if (!boundSession.isHistoricalCopy && !await prisma.pairingSession.findFirst({ where: { loginRequestId: id }, select: { id: true } })) {
      return fail('该登录请求没有绑定电脑客户端，请重新扫码提交', 400);
    }

    const storage = await getStorageSettings();
    const verifiedFiles = await assertReviewMaterials(prisma, id, loginRequest.candidateId, loginRequest.examId, storage);
    const approved = await withSessionWrite(boundSession.id, async (tx) => {
      const pendingSession = await requirePending(tx);
      await assertReviewMaterials(tx, id, loginRequest.candidateId, loginRequest.examId, storage, verifiedFiles);
      const { candidate, exam: _exam, ...session } = pendingSession;
      const firstStartedAt = candidate.startedAt || session.startedAt;
      const sessionStatus = session.lockdown ? 'LOCKED' : firstStartedAt ? 'IN_EXAM' : 'APPROVED';
      const now = new Date();
      const updated = await tx.loginRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          reviewedById: user.id,
          reviewedByName,
          reviewMode: 'MANUAL',
          reviewedAt: now
        }
      });
      // Heartbeats/recovery may already have updated device bindings and USB
      // fingerprints while waiting for review. Approval must preserve them.
      const data = { status: sessionStatus, approvedAt: now, startedAt: firstStartedAt, endedAt: null, updatedAt: now } as const;
      await tx.clientSession.updateMany({ where: { id: boundSession.id }, data });
      await tx.candidate.updateMany({
        where: { id: loginRequest.candidateId },
        data: { status: session.lockdown || candidate.abnormal ? 'ONLINE_ABNORMAL' : firstStartedAt ? 'ONLINE_NORMAL' : 'APPROVED' }
      });
      return { updated, session: { ...session, ...data } };
    }, { signal: request.signal });

    return ok({ updated: approved.updated, session: publicClientSession(approved.session) });
  } catch (error) {
    if (error instanceof SessionWriteQueueError) return fail(error.message, error.status);
    if (error instanceof LoginFlowError) return fail(error.message, error.status);
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export const OPTIONS = options;
