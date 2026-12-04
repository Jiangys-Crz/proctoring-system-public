import { proctorSessionEndAt, requireContestSession } from '@/lib/client-contest';
import { admittedContestLoad } from '@/lib/request-admission';
import { readClientSubmissionHistory } from '@/lib/client-submission-history';
import { serializeContestState } from '@/lib/client-contest-state';
import { nativeJudgeLanguages } from '@/lib/native-judge';
import { prisma } from '@/lib/db';
import { isLocalContest, serializeLocalContest } from '@/lib/local-contest';
import { fail, ok, toErrorMessage } from '@/lib/http';
import { canCandidateSubmit, canViewTeamSubmissions } from '@/lib/contest-format';
import { candidateStartDeadline, flexibleExam } from '@/lib/contest-rules';
import { isPublicTestExam } from '@/lib/public-test';
import { syncPublicTestProblem } from '@/lib/public-test-judge';

function splitMemberText(value: string | null | undefined) {
  return String(value || '').split(/[、,，;；\n\r]+/).map(item => item.trim()).filter(Boolean);
}

export async function GET(request: Request) {
  return admittedContestLoad(request, () => handleGet(request));
}

async function handleGet(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get('sessionId') || '';
    if (!sessionId) return fail('缺少 sessionId', 400);
    const authorized = await requireContestSession(request, sessionId);
    if (!authorized.ok) return fail(authorized.message, authorized.status);

    const session = authorized.session;
    if (await isPublicTestExam(session.examId)) session.exam.problems = [await syncPublicTestProblem(session.examId)];
    const [candidateCount, room, teamCandidates] = await Promise.all([
      prisma.candidate.count({ where: { examId: session.exam.id } }),
      prisma.examRoom.findFirst({
        where: { examId: session.exam.id, candidates: { some: { candidateId: session.candidate.id } } },
        select: { name: true },
      }),
      session.exam.contestType === 'TEAM' && session.candidate.teamName
        ? prisma.candidate.findMany({
            where: { examId: session.exam.id, teamName: session.candidate.teamName },
            select: { name: true, isTeamLeader: true, examNumber: true },
            orderBy: [{ isTeamLeader: 'desc' }, { examNumber: 'asc' }],
          })
        : Promise.resolve([]),
    ]);
    const teamMemberNames = Array.from(new Set([
      ...teamCandidates.map(candidate => candidate.name || candidate.examNumber),
      ...splitMemberText(session.candidate.teamMembers),
    ]));
    const candidateUser = {
      uid: session.candidate.id,
      username: session.candidate.examNumber,
      displayName: session.candidate.name || session.candidate.teamName || session.candidate.examNumber,
      examNumber: session.candidate.examNumber,
      name: session.candidate.name || '',
      school: session.candidate.school || '',
      college: session.candidate.college || '',
      major: session.candidate.major || '',
      groupName: session.candidate.groupName || '',
      roomName: room?.name || '',
      seatNo: session.candidate.seatNo || '',
      teamName: session.candidate.teamName || '',
      teamMembers: teamMemberNames,
      studentId: session.candidate.studentId || '',
      isTeamLeader: session.candidate.isTeamLeader,
    };
    if (isLocalContest(session.exam)) {
      const submissions = await readClientSubmissionHistory(session, searchParams.get('summaryOnly') === 'true');
      const local = serializeLocalContest({
        exam: session.exam,
        candidate: session.candidate,
        session: {
          id: session.id,
          status: session.status,
          startedAt: session.startedAt,
          lockdown: session.lockdown,
          lockdownReason: session.lockdownReason,
          latestStartAt: candidateStartDeadline(session.exam, session.candidate.lateStartAllowedAt),
          flexible: flexibleExam(session.exam),
          effectiveEndAt: proctorSessionEndAt(session).toISOString(),
        },
        roomName: room?.name,
        teamMemberNames,
        submissions: [],
        languages: nativeJudgeLanguages,
      });
      return ok({
        ...local,
        submissions,
        revision: serializeContestState(session).revision,
        serverNow: new Date().toISOString(),
        contest: { ...local.contest, endAt: proctorSessionEndAt(session).toISOString(), latestStartAt: candidateStartDeadline(session.exam, session.candidate.lateStartAllowedAt).toISOString(), candidateCount, allowTeamSubmissionView: canViewTeamSubmissions(session.exam) },
        session: {
          id: session.id,
          status: session.status,
          startedAt: session.startedAt,
          lockdown: session.lockdown,
          lockdownReason: session.lockdownReason,
          latestStartAt: candidateStartDeadline(session.exam, session.candidate.lateStartAllowedAt),
          flexible: flexibleExam(session.exam),
          effectiveEndAt: proctorSessionEndAt(session).toISOString(),
          canSubmit: canCandidateSubmit(session.exam, session.candidate),
          canViewSubmissions: true,
        },
        user: candidateUser,
      });
    }
    return fail('该考试尚未配置本地题目', 409);
  } catch (error) {
    return fail(toErrorMessage(error), 502);
  }
}

export { clientApiPreflight as OPTIONS } from '@/lib/client-api-cors';
