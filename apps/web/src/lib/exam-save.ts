import { ContestRuleSchema, isBrowserExam } from '@cwnupaa/proctor-shared';
import type { ReactionLogoMatchBy, User } from '@prisma/client';
import { lockNativeProblems, nativeExamProblem, NativeProblemError } from './native-problems';
import { pruneDeletedProblemRevisions } from './native-problem-deletion';
import { nextExamCode } from './exam-code';
import { prisma } from './db';
import { getHydroSettings } from './settings';
import { assertHydroBrowserOriginKey, assertNovaJudgeOriginKey, ExamSettingsError, normalizeExamSettings, sameUrlOrigin, type ExamSettingsInput } from './exam-settings';
import { enableHydroBrowserContest, hydroBrowserConnection } from './hydro-browser';
import { revokeInvalidContestLiveSchedule } from './contest-live-config';
import { removeContestLiveConnections } from './contest-live-media';
import { candidateLoginOpensAt } from './contest-rules';
import { canManageExam } from './permissions';

export async function saveExam(input: ExamSettingsInput & { reactionLogoMatchBy?: ReactionLogoMatchBy }, actor: string | Pick<User, 'id' | 'role'>, examId?: string, suppliedNovaJudgeKey?: string | null, suppliedHydroBrowserKey?: string | null, suppliedHydroBrowserEventFeedKey?: string | null, expectedUpdatedAt?: Date) {
  const userId = typeof actor === 'string' ? actor : actor.id;
  const { administratorIds, problemIds, scoreboardFrozenAt: _frozen, ...fields } = input;
  const nativeRule = ContestRuleSchema.safeParse(input.contestRule).success;
  if (!examId && !nativeRule) throw new ExamSettingsError(`新考试仅支持 ${ContestRuleSchema.options.join('、')} 赛制`);
  const settings = normalizeExamSettings(input);
  const browser = isBrowserExam(input.platform);
  const hydro = input.platform === 'HYDRO_BROWSER' ? await getHydroSettings() : null;
  if (input.platform === 'HYDRO_BROWSER') {
    try { hydroBrowserConnection(settings, hydro!); }
    catch (error) { throw new ExamSettingsError(error instanceof Error ? error.message : 'HydroOJ 配置无效'); }
  }
  const admins = administratorIds === undefined ? undefined : [...new Set(administratorIds)];
  if (admins && await prisma.user.count({ where: { id: { in: admins } } }) !== admins.length) {
    throw new ExamSettingsError('部分比赛管理员不存在，请重新选择');
  }
  const selected = browser || problemIds === undefined ? undefined : [...new Set(problemIds)];
  const currentProblems = examId ? await prisma.examProblem.findMany({ where: { examId } }) : [];
  const problems = selected ? await Promise.all(selected.map(async (id, order) => {
    const existing = currentProblems.find(problem => problem.hydroProblemId === id);
    if (existing) return { existing, order };
    try {
      return { order, data: { ...await nativeExamProblem(id), scorePercent: 100, score: 100 } };
    } catch (error) {
      if (error instanceof NativeProblemError) throw new ExamSettingsError(error.message, error.status);
      throw error;
    }
  })) : undefined;
  const { exam, staleLiveConnections } = await prisma.$transaction(async tx => {
    try { await lockNativeProblems(tx, problems?.flatMap(problem => problem.data ? [problem.data.hydroProblemId] : []) ?? []); }
    catch (error) {
      if (error instanceof NativeProblemError) throw new ExamSettingsError(error.message, error.status);
      throw error;
    }
    let enableHydro = !examId && input.platform === 'HYDRO_BROWSER';
    if (examId) {
      await tx.$queryRaw`SELECT id FROM Exam WHERE id = ${examId} FOR UPDATE`;
      if (typeof actor !== 'string' && !await canManageExam(actor, examId, tx)) {
        throw new ExamSettingsError('无权编辑该考试', 403);
      }
      const current = await tx.exam.findUniqueOrThrow({ where: { id: examId } });
      if (!nativeRule && current.contestRule !== input.contestRule) throw new ExamSettingsError('历史赛制仅适用于原有考试');
      if ((settings.contestType !== current.contestType || settings.teamAccountMode !== current.teamAccountMode)
        && await tx.candidate.count({ where: { examId } })) {
        throw new ExamSettingsError('已有考生后不能切换比赛类型或团队账号方式，请先清空考生名单');
      }
      if (browser) {
        if (expectedUpdatedAt && +current.updatedAt !== +expectedUpdatedAt) {
          throw new ExamSettingsError('考试配置已更新，请刷新后重试', 409);
        }
        const targetChanged = current.platformBaseUrl !== settings.platformBaseUrl || current.platformContestId !== settings.platformContestId;
        if (targetChanged) {
          if ((current.published && new Date() >= candidateLoginOpensAt(current))
            || await tx.loginRequest.count({ where: { examId } })) {
            throw new ExamSettingsError('考试开放登录后不能更换答题平台地址或比赛 ID', 409);
          }
          if (await tx.reaction.count({ where: { examId } })) throw new ExamSettingsError('该考试已有 Reaction 记录，请另行发布考试以更换比赛来源', 409);
          await tx.reactionEvent.deleteMany({ where: { examId } });
          await tx.reactionConfig.updateMany({
            where: { examId, initializedAt: { not: null } },
            data: { initializedAt: new Date(), feedStatus: 'STOPPED', lastEventAt: null, lastError: null, leaseToken: null, leaseUntil: null },
          });
        }
        if (input.platform === 'NOVAJUDGE') {
          assertNovaJudgeOriginKey(current.platformBaseUrl, settings.platformBaseUrl, suppliedNovaJudgeKey);
          settings.novaJudgeApiKey = suppliedNovaJudgeKey?.trim() || current.novaJudgeApiKey;
        }
        if (input.platform === 'HYDRO_BROWSER') {
          assertHydroBrowserOriginKey(current.platformBaseUrl, settings.platformBaseUrl, suppliedHydroBrowserKey);
          settings.hydroBrowserApiKey = suppliedHydroBrowserKey?.trim() || current.hydroBrowserApiKey;
          settings.hydroBrowserEventFeedApiKey = suppliedHydroBrowserEventFeedKey?.trim()
            || (sameUrlOrigin(current.platformBaseUrl, settings.platformBaseUrl) ? current.hydroBrowserEventFeedApiKey : null);
          enableHydro = !current.published || targetChanged || +current.endAt !== +settings.endAt || current.hydroBrowserApiKey !== settings.hydroBrowserApiKey;
        }
      }
      if (problems) {
        const fresh = await tx.examProblem.findMany({ where: { examId } });
        if (fresh.length !== currentProblems.length || fresh.some(row => { const prior = currentProblems.find(p => p.id === row.id); return !prior || prior.hydroProblemId !== row.hydroProblemId || prior.hydroDomain !== row.hydroDomain || prior.order !== row.order || prior.sourceDeleted !== row.sourceDeleted; })) throw new ExamSettingsError('题目列表在编辑期间已改变，请刷新后重试');
      }
    }
    const allData = {
      ...fields, ...settings, platformBaseUrl: browser ? settings.platformBaseUrl : (process.env.APP_BASE_URL || 'http://localhost:4031'),
      ...(browser ? { published: true } : selected ? { published: selected.length > 0 } : {}),
    };
    // Existing exams control live push settings through their dedicated endpoint.
    // Saving an older editor draft must never overwrite a newer live switch/configuration.
    const { externalBoardEnabled, externalBoardBaseUrl, externalBoardApiKey, externalBoardEventId, externalBoardIntervalSeconds, ...ordinaryData } = allData;
    const data = examId ? ordinaryData : allData;
    const exam = examId
      ? await tx.exam.update({ where: { id: examId }, data })
      : await tx.exam.create({ data: { ...data, examCode: await nextExamCode(tx, settings.startAt), createdById: userId } });
    if (admins) {
      await tx.examAdministrator.deleteMany({ where: { examId: exam.id } });
      if (admins.length) await tx.examAdministrator.createMany({ data: admins.map(id => ({ examId: exam.id, userId: id })) });
    }
    if (problems) {
      const removedProblems = currentProblems.filter(p => !selected!.includes(p.hydroProblemId));
      const removed = removedProblems.map(p => p.id);
      if (removed.length && await tx.contestSubmission.count({ where: { problemId: { in: removed } } })) {
        throw new ExamSettingsError('已有提交记录的题目不能从考试中移除');
      }
      await tx.examProblem.deleteMany({ where: { examId: exam.id, id: { in: removed } } });
      // Move retained rows out of the unique order range before reordering.
      for (const problem of currentProblems.filter(p => !removed.includes(p.id))) {
        await tx.examProblem.update({ where: { id: problem.id }, data: { order: -problem.order - 1 } });
      }
      for (const problem of problems) {
        if (problem.existing) await tx.examProblem.update({ where: { id: problem.existing.id }, data: { order: problem.order } });
        else await tx.examProblem.create({ data: { ...problem.data!, examId: exam.id, order: problem.order } });
      }
      await pruneDeletedProblemRevisions(tx, removedProblems.flatMap(problem => problem.nativeRevisionId ?? []));
    }
    if (enableHydro) {
      try { await enableHydroBrowserContest(exam, hydro!); }
      catch (error) { throw new ExamSettingsError(error instanceof Error ? error.message : 'HydroOJ 比赛接入失败'); }
    }
    const staleLiveConnections = examId ? await revokeInvalidContestLiveSchedule(tx, exam) : [];
    return { exam, staleLiveConnections };
  }, { isolationLevel: 'ReadCommitted', timeout: 15_000 });
  await removeContestLiveConnections(staleLiveConnections, '考试已保存，部分直播观看连接暂未断开，请重试');
  return exam;
}
