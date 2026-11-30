import { candidateLoginIpEnabled } from '@/lib/room-login-ip';
import { effectiveEnd } from '@/lib/contest-rules';
import { restrictHydroBrowserAccount } from '@/lib/hydro-browser';
import { admittedLogin, admittedPairPoll, settleReads } from '@/lib/request-admission';
import { DesktopPairRequestSchema, isDesktopReleaseRuntime, isDesktopTarget } from '@cwnupaa/proctor-shared';
import { prisma } from '@/lib/db';
import { publicTestExamId } from '@/lib/public-test';
import { publicClientSession, verifyClientTokenForSession, verifyClientTokenValueForSession } from '@/lib/client-auth';
import { desktopPairToken } from '@/lib/desktop-pair-token';
import { createPairSecret, PAIR_SECRET_PATTERN, verifyPairSecret } from '@/lib/pairing-security';
import { createPairingSession } from '@/lib/pairing-create';
import { consumeInitialPairingAttempt } from '@/lib/pairing-limits';
import { UploadSecurityError } from '@/lib/upload-security';
import { withSessionWrite, SessionWriteQueueError } from '@/lib/session-write';
import { revokedClientSessionResponse } from '@/lib/client-session-response';
import { isPublishedDesktopVersion } from '@/lib/desktop-releases';
import { publicDto } from '@/lib/public-dto';
import { assertLoginIp, desktopRequestIp } from '@/lib/login-ip';
import { LoginFlowError } from '@/lib/room-login-policy';
import { options, fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';

function pairingFailure(message: string, status: number, code: 'PAIRING_EXPIRED' | 'PAIRING_INVALID') {
  return Response.json({ ok: false, code, message }, { status, headers: {
    'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'
  } });
}

export async function POST(request: Request) {
  return admittedLogin(request, () => handlePost(request));
}

async function handlePost(request: Request) {
  try {
    const input = await parseBody(request, DesktopPairRequestSchema, 16 * 1024);
    if (input.publicTest && input.sessionId) return fail('测试登录二维码不能用于恢复已有会话', 400);
    if (input.publicTest && !input.screenOk) return fail('请先完成屏幕检测', 400);
    if (!input.sessionId) await consumeInitialPairingAttempt(input.deviceId);
    const runtime = request.headers.get('x-proctor-desktop-runtime');
    const target = request.headers.get('x-proctor-desktop-target');
    if (!input.sessionId && target !== null && !isDesktopTarget(target)) return fail('客户端架构无效', 400);
    if (!input.sessionId && !await isPublishedDesktopVersion(request.headers.get('host'), input.os, input.clientVersion,
      isDesktopReleaseRuntime(runtime) ? runtime : undefined, isDesktopTarget(target) ? target : undefined)) {
      return fail('请从监考后台主页下载最新版客户端，在原安装位置替换旧版本后重新登录', 426);
    }
    const poll = createPairSecret('POLL');
    const recovery = input.sessionId || input.publicTest ? createPairSecret('RECOVERY') : null;
    const qrLogin = !input.sessionId && !input.publicTest ? createPairSecret('RECOVERY') : null;
    const now = new Date();
    const data = {
      purpose: input.sessionId ? 'RECOVERY' : input.publicTest ? 'TEST_INITIAL' : 'INITIAL',
      pollTokenHash: poll.hash, recoveryTokenHash: recovery?.hash ?? qrLogin?.hash,
      recoverySessionId: input.sessionId,
      desktopDeviceId: input.deviceId, hostname: input.hostname, os: input.os,
      desktopLoginIp: desktopRequestIp(request),
      clientVersion: input.clientVersion, screenOk: input.screenOk,
      desktopCameraOk: input.desktopCameraOk, peripheralsFingerprint: input.peripheralsFingerprint,
      expiresAt: new Date(now.getTime() + 5 * 60 * 1000),
    };
    let pairing;
    if (input.sessionId) {
      const result = await withSessionWrite(input.sessionId, async (tx) => {
        const session = await tx.clientSession.findUnique({ where: { id: input.sessionId }, include: { exam: true, candidate: { select: { startedAt: true, status: true } } } });
        if (session?.revokedAt) return { error: 'REVOKED' as const };
        if (!session || session.desktopDeviceId !== input.deviceId || !verifyClientTokenForSession(request, session, 'DESKTOP')) return { error: 'UNAUTHORIZED' as const };
        if (session.status === 'FINISHED' || session.candidate.status === 'FINISHED' || effectiveEnd(session.exam, session.candidate.startedAt || session.startedAt) <= new Date()) return { error: 'FINISHED' as const };
        return { pairing: await createPairingSession(tx, { ...data,
          loginRequestId: session.loginRequestId, desktopTokenIssuedAt: new Date(),
          expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        }) };
      }, { signal: request.signal });
      if ('error' in result) {
        if (result.error === 'REVOKED') return revokedClientSessionResponse();
        return fail(result.error === 'FINISHED' ? '考试会话已经结束' : '桌面客户端会话令牌无效或已过期', result.error === 'FINISHED' ? 409 : 401);
      }
      pairing = result.pairing;
    } else {
      // Device IDs are labels, never proof of ownership of an existing session.
      pairing = await createPairingSession(prisma, data);
    }
    return ok({ pairCode: pairing.pairCode, purpose: pairing.purpose,
      expiresAt: pairing.expiresAt, serverNow: new Date(), pollToken: poll.secret,
      ...(qrLogin ? { qrLoginSecret: qrLogin.secret } : {}),
      ...(recovery ? input.publicTest ? { testSecret: recovery.secret } : { recoverySecret: recovery.secret } : {}),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof UploadSecurityError) return fail(error.message, error.status);
    if (error instanceof SessionWriteQueueError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}

export async function GET(request: Request) {
  return admittedPairPoll(request, () => pollPair(request));
}

async function pollPair(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const deviceId = searchParams.get('deviceId');
    const pairCode = searchParams.get('pairCode');
    if (!deviceId || !pairCode) return fail('缺少 deviceId 或 pairCode', 400);
    const pollToken = request.headers.get('x-proctor-pair-poll-token');
    if (!pollToken || !PAIR_SECRET_PATTERN.test(pollToken)) return pairingFailure('桌面配对查询凭证无效，请重新生成二维码', 401, 'PAIRING_INVALID');
    const current = await prisma.pairingSession.findUnique({ where: { pairCode }, select: {
      id: true, pairCode: true, purpose: true, desktopDeviceId: true, pollTokenHash: true, loginRequestId: true,
      recoverySessionId: true, claimedAt: true, expiresAt: true, desktopTokenIssuedAt: true,
    } });
    if (!current || current.desktopDeviceId !== deviceId) return pairingFailure('配对不存在，请重新生成二维码', 404, 'PAIRING_INVALID');
    if (!verifyPairSecret('POLL', pollToken, current.pollTokenHash)) return pairingFailure('桌面配对查询凭证无效，请重新生成二维码', 401, 'PAIRING_INVALID');
    if (!current.loginRequestId && !current.claimedAt && current.expiresAt <= new Date()) return pairingFailure('配对二维码已过期，请重新生成', 410, 'PAIRING_EXPIRED');
    // Only an authenticated waiter can load the linked exam, candidate and
    // sessions. A blank QR poll does a single narrow read.
    const [loginRequest, directSession] = await settleReads([
      current.loginRequestId ? prisma.loginRequest.findUnique({ where: { id: current.loginRequestId }, select: {
        id: true, examId: true, candidateId: true, status: true, rejectReason: true,
        candidate: true, exam: true, clientSessions: { orderBy: { createdAt: 'desc' }, take: 1 },
      } }) : Promise.resolve(null),
      current.recoverySessionId && ['RECOVERY', 'DESKTOP_RECOVERY', 'TEST_DESKTOP_RECOVERY', 'TEST_INITIAL', 'INITIAL'].includes(current.purpose)
        ? prisma.clientSession.findUnique({ where: { id: current.recoverySessionId }, include: { exam: true, candidate: true } })
        : Promise.resolve(null),
    ] as const);
    if (!loginRequest && !current.claimedAt && current.expiresAt <= new Date()) return pairingFailure('配对二维码已过期，请重新生成', 410, 'PAIRING_EXPIRED');
    const session = directSession || loginRequest?.clientSessions[0] || null;
    const rejected = loginRequest?.status === 'REJECTED';
    if (session?.revokedAt && !rejected) return revokedClientSessionResponse();
    const testExamId = session || loginRequest ? await publicTestExamId() : '';
    const testContext = directSession && testExamId === directSession.examId ? directSession : null;
    const context = loginRequest || testContext;
    if (context && session && !rejected && !session.revokedAt && session.status !== 'FINISHED') {
      await restrictHydroBrowserAccount(context.exam, context.candidate);
    }
    const room = context ? await prisma.examRoom.findFirst({
      where: { examId: context.examId, candidates: { some: { candidateId: context.candidateId } } },
      select: { name: true, requireFrontCamera: true, requireSecondCamera: true, loginMode: true },
    }) : null;
    let desktopSessionToken: string | null = null;
    let safeSession = publicDto(publicClientSession(session?.revokedAt ? null : session));
    if (session && !rejected && (current.purpose === 'INITIAL' || (['DESKTOP_RECOVERY', 'TEST_DESKTOP_RECOVERY', 'TEST_INITIAL'].includes(current.purpose) && current.claimedAt))) {
      const incomingIp = desktopRequestIp(request);
      // An already authenticated desktop keeps its existing session when its
      // network egress changes. IP binding still gates first token delivery.
      if (testExamId !== session.examId && !verifyClientTokenForSession(request, session, 'DESKTOP')) {
        const [ipEnabled, ipCandidate] = await settleReads([
          candidateLoginIpEnabled(prisma, session.examId, session.candidateId),
          prisma.candidate.findUnique({ where: { id: session.candidateId }, select: { loginIp: true } })
        ]);
        if (!ipCandidate) return fail('考试或考生不存在', 404);
        assertLoginIp(ipEnabled, ipCandidate.loginIp, incomingIp);
      }
      const token = desktopPairToken(current.id, session.id, pollToken);
      // Waiting-review clients poll every 2.5 seconds as well as heartbeating.
      // A recently seen, correctly bound token needs neither reissuing nor
      // another write lock. Expired/rebound sessions still take the locked path.
      const alreadyLive = current.desktopTokenIssuedAt && session.status !== 'FINISHED' && session.desktopOfflineAt === null
        && session.desktopDeviceId === deviceId && session.lastDesktopSeenAt
        && session.lastDesktopSeenAt.getTime() > Date.now() - 5_000
        && verifyClientTokenValueForSession(token.token, session, 'DESKTOP');
      const issued = alreadyLive ? session : await withSessionWrite(session.id, async (tx) => {
        const latest = await tx.clientSession.findUnique({ where: { id: session.id } });
        if (!latest || latest.status === 'FINISHED' || latest.revokedAt || latest.desktopDeviceId !== deviceId) return null;
        const latestPair = await tx.pairingSession.findUnique({ where: { id: current.id }, select: {
          pollTokenHash: true, purpose: true, desktopTokenIssuedAt: true,
        } });
        if (!latestPair || latestPair.pollTokenHash !== current.pollTokenHash || latestPair.purpose !== current.purpose) return null;
        const now = new Date();
        const seen = { lastDesktopSeenAt: now, desktopOfflineAt: null, updatedAt: now };
        if (latestPair.desktopTokenIssuedAt) {
          // A stale pairing cannot replace a token installed by a later login.
          if (!verifyClientTokenValueForSession(token.token, latest, 'DESKTOP')) return null;
          // A heartbeat may have refreshed the desktop while the poll waited
          // for the row lock. Keep its update instead of writing again.
          if (latest.desktopOfflineAt === null && latest.lastDesktopSeenAt && latest.lastDesktopSeenAt.getTime() > now.getTime() - 5000) return latest;
          await tx.clientSession.updateMany({ where: { id: session.id }, data: seen });
          return { ...latest, ...seen };
        }
        const claimed = await tx.pairingSession.updateMany({
          where: { id: current.id, purpose: current.purpose, desktopTokenIssuedAt: null, pollTokenHash: current.pollTokenHash },
          data: { desktopTokenIssuedAt: now },
        });
        if (!claimed.count) return null;
        const data = { ...seen, desktopTokenHash: token.tokenHash };
        await tx.clientSession.updateMany({ where: { id: session.id }, data });
        return { ...latest, ...data };
      }, { signal: request.signal });
      if (!issued) return pairingFailure('原配对已失效或会话已结束，请重新登录', 410, 'PAIRING_INVALID');
      if (!verifyClientTokenForSession(request, issued, 'DESKTOP')) desktopSessionToken = token.token;
      safeSession = publicDto(publicClientSession(issued));
    }
    return ok({ pairCode: current.pairCode, serverNow: new Date(), claimedAt: current.claimedAt, desktopSessionToken,
      testLogin: testContext && current.claimedAt ? { status: 'APPROVED', candidate: publicDto(testContext.candidate), exam: publicDto(testContext.exam),
        requirements: { roomName: room?.name, requireFrontCamera: true, requireSecondCamera: true, loginMode: 'SECOND_CAMERA_QR', isPublicTest: true }, session: safeSession } : null,
      loginRequest: loginRequest && !(current.purpose === 'TEST_DESKTOP_RECOVERY' && !current.claimedAt) ? {
        id: loginRequest.id, status: loginRequest.status, rejectReason: loginRequest.rejectReason,
        candidate: publicDto(loginRequest.candidate), exam: publicDto(loginRequest.exam),
        requirements: room ? { roomName: room.name, requireFrontCamera: room.requireFrontCamera,
          requireSecondCamera: room.requireSecondCamera, loginMode: room.loginMode, isPublicTest: testExamId === loginRequest.examId } : {
          roomName: null, requireFrontCamera: loginRequest.exam.requireFrontCamera,
          requireSecondCamera: loginRequest.exam.requireMiniProgram, loginMode: 'CREDENTIALS' as const,
        }, session: safeSession || null,
      } : null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof SessionWriteQueueError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), error instanceof LoginFlowError ? error.status : 500);
  }
}

export const OPTIONS = options;
