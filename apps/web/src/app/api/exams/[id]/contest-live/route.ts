import { AuthError } from '@/lib/auth';
import { contestLiveHeaders, contestLiveViewer, contestLiveViewerUnchanged, requireContestLiveManager } from '@/lib/contest-live-access';
import { resolveContestLiveRotation } from '@/lib/contest-live-rotation-state';
import { contestLiveBroadcast } from '@/lib/contest-live-broadcast';
import { updateContestLiveConfig } from '@/lib/contest-live-config';
import { contestLiveSourceUnchanged, readContestLiveData } from '@/lib/contest-live-data';
import { validContestFreezeTime } from '@/lib/contest-live-contract';
import { contestLiveMedalsError } from '@/lib/contest-live-medals';
import { contestLiveSettingsPatchSchema, mergeContestLiveSettings } from '@/lib/contest-live-settings';
import { contestEtagMatches } from '@/lib/contest-response-etag';
import { admittedContestLiveRead } from '@/lib/heavy-read-admission';
import { fail, ok, parseBody, RequestParseError, toErrorMessage } from '@/lib/http';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };
const liveAdminPatchSchema = contestLiveSettingsPatchSchema.extend({ expectedFreezeAt: z.iso.datetime().optional() });

async function loadBroadcast(request: Request, { params }: Context) {
  try {
    const { id } = await params;
    const viewer = await contestLiveViewer(request, id);
    const query = new URL(request.url).searchParams;
    const scoreboardOnly = query.get('view') === 'scoreboard';
    if (scoreboardOnly && !viewer.settings.freeze.at) throw new AuthError('请先在 XCPC Live 设置中手动设置封榜时间', 403);
    let settings = viewer.settings;
    const content = await readContestLiveData(id, async teams => {
      if (settings.teamRotation) {
        settings = viewer.mediaAllowed && !scoreboardOnly ? await resolveContestLiveRotation(id, settings, teams)
          : { ...settings, teamSlots: [], selectedTeamIds: [] };
      }
      return scoreboardOnly ? [] : [...settings.selectedTeamIds, ...settings.spotlight.teamIds];
    }, scoreboardOnly ? 'normal' : settings.scoreboard.version, settings.freeze);
    if (!content) return fail('该考试暂无赛事数据', 404);
    const broadcast = await contestLiveBroadcast(content.data, { ...viewer, settings, mediaAllowed: viewer.mediaAllowed && !scoreboardOnly });
    const [latest, sourceUnchanged] = await Promise.all([
      contestLiveViewer(request, id), contestLiveSourceUnchanged(id, content.sourceRevision),
    ]);
    if (!sourceUnchanged || !contestLiveViewerUnchanged(viewer, latest)) {
      throw new AuthError('直播访问授权或设置已更新，正在重新同步', 409);
    }
    if (query.get('overlay') === '1' || (viewer.manage && query.get('view') === 'control')) {
      // The overlay consumes standings and media state. The upstream read clock
      // may change even when all displayed values are identical.
      const etag = `W/"${createHash('sha256').update(JSON.stringify({ ...broadcast,
        contest: { ...broadcast.contest, updatedAt: null },
      })).digest('base64url')}"`;
      const headers = { ...contestLiveHeaders, etag, 'x-contest-server-time': String(Date.now()) };
      if (contestEtagMatches(request, etag)) {
        return new Response(null, { status: 304, headers });
      }
      return ok(broadcast, { headers });
    }
    return ok(broadcast, { headers: contestLiveHeaders });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    return fail(toErrorMessage(error), 500);
  }
}

export function GET(request: Request, context: Context) {
  return admittedContestLiveRead(request, () => loadBroadcast(request, context));
}

export async function PATCH(request: Request, { params }: Context) {
  try {
    const { id } = await params;
    await requireContestLiveManager(id, request);
    const { expectedFreezeAt, ...patch } = await parseBody(request, liveAdminPatchSchema, 256 * 1024);
    // Pin the team actually on air at the click, even if the director's last poll was several seconds ago.
    const stopping = patch.teamRotation === null && patch.teamSlots === undefined && patch.selectedTeamIds === undefined
      ? await resolveContestLiveRotation(id, (await contestLiveViewer(request, id)).settings) : null;
    const result = await updateContestLiveConfig(id, (config, exam) => {
      const freezeAt = patch.freeze?.at;
      if (expectedFreezeAt !== undefined && freezeAt !== null) throw new AuthError('解绑参数不正确', 400);
      if (expectedFreezeAt !== undefined && config.settings.freeze.at && config.settings.freeze.at !== expectedFreezeAt) {
        throw new AuthError('其他导播已更新直播绑定，请刷新后重试', 409);
      }
      if (freezeAt && !validContestFreezeTime(freezeAt, exam)) {
        throw new AuthError('封榜时间必须在比赛开始和结束之间', 400);
      }
      if (patch.teamRotation) {
        if ((patch.teamMode ?? config.settings.teamMode) !== 'single') throw new AuthError('自动轮播只支持单队伍布局', 400);
        if (patch.teamRotation.primary === 'empty' && patch.teamRotation.secondary === 'empty') throw new AuthError('请至少选择一种轮播媒体', 400);
        if (!(patch.freeze?.at ?? config.settings.freeze.at) || freezeAt === null) throw new AuthError('请先绑定 XCPC Live', 403);
      }
      if (stopping && JSON.stringify(stopping.teamRotation) !== JSON.stringify(config.settings.teamRotation)) {
        throw new AuthError('轮播设置已更新，请刷新后重试', 409);
      }
      const stoppedSlot = stopping?.teamSlots?.[0];
      const settings = mergeContestLiveSettings(config.settings, stopping?.teamRotation
        ? { ...patch, teamSlots: stoppedSlot ? [{ ...stoppedSlot, primary: stopping.teamRotation.primary, secondary: stopping.teamRotation.secondary }] : [] }
        : patch);
      const medalsError = contestLiveMedalsError(settings.medals);
      if (medalsError) throw new AuthError(medalsError, 400);
      if ((patch.publicEnabled || patch.publicMediaEnabled) && !settings.freeze.at) {
        throw new AuthError('请先在 XCPC Live 设置中手动设置封榜时间', 403);
      }
      if (patch.freeze?.revealed && (!settings.freeze.at || Date.parse(settings.freeze.at) > Date.now())) {
        throw new AuthError('XCPC Live 开始封榜后才能解封', 400);
      }
      if (freezeAt === null) {
        return { settings: { ...settings, publicEnabled: false, publicMediaEnabled: false }, obsKeyHash: null };
      }
      return { ...config, settings };
    });
    return ok({ settings: { ...result.settings, obsKeyActive: Boolean(result.obsKeyHash) } }, { headers: contestLiveHeaders });
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message, error.status);
    if (error instanceof RequestParseError) return fail(error.message, 400, error.details);
    return fail(toErrorMessage(error), 500);
  }
}
