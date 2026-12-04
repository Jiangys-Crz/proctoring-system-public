import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Prisma } from '@prisma/client';
import { prisma } from '../src/lib/db';
import { eventHash, fetchReactionFeed, readNdjson } from '../src/lib/reaction-domain';
import { requireNovaContestEventFeed } from '../src/lib/contest-live-event-feed';
import { acceptReactionEvent } from '../src/lib/reaction-events';
import { maintainReactionCache } from '../src/lib/reaction-retention';
import { captureReaction, generateStoredReaction } from '../src/lib/reaction-media';
import { beginReactionRankingSnapshot, completeReactionRankingSnapshot, rankingEventTypes } from '../src/lib/reaction-ranking';
import type { CcsEvent } from '../src/lib/reaction-domain';
import { createHydroReactionPollState, pollHydroReactions, type HydroReactionPollState } from '../src/lib/reaction-hydro-recorder';
import { consumeHydroCcsFeed } from '../src/lib/reaction-hydro-ccs';
import { reactionSource } from '../src/lib/reaction-source';
import { refreshOrganizationCatalogIfDue } from '../src/lib/reaction-branding';
import { processFileDeletions } from '../src/lib/file-deletion';

const token=crypto.randomUUID();
type RunningFeed = { controller: AbortController; source: string; cutover: number | null; done?: Promise<void> };
const feeds=new Map<string,RunningFeed>();
const deleting=new Set<string>();
const readyExams=new Set<string>();
let stopped=false, mediaBusy=false;
let mediaWake: ReturnType<typeof setTimeout> | undefined;
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const jobError=(error:unknown,fallback:string)=>error instanceof Error && /^REACTION_(STORAGE_LIMIT|JOB_CANCELLED|STORAGE_ACCOUNTING_UNINITIALIZED|GENERATOR_[A-Z_0-9]+)$/.test(error.message)?error.message:fallback;
async function feed(examId:string,running:RunningFeed) {
  const { controller } = running;
  const wait = (ms: number) => sleep(ms, undefined, { signal: controller.signal }).catch(error => {
    if (!controller.signal.aborted) throw error;
  });
  let backoff=1000;
  let hydroState:HydroReactionPollState|undefined;
  let hydro=false;
  while(!controller.signal.aborted) {
    try {
      const exam=await prisma.exam.findUniqueOrThrow({where:{id:examId},include:{reactionConfig:true}});
      controller.signal.throwIfAborted();
      if(!exam.reactionEnabled || !exam.reactionConfig || exam.reactionConfig.leaseToken!==token) break;
      hydro=exam.platform!=='NOVAJUDGE';
      if(hydro) {
        if(!exam.reactionConfig.initializedAt) {
          exam.reactionConfig=await prisma.reactionConfig.update({where:{examId,leaseToken:token,initializedAt:null},data:{initializedAt:new Date()}});
          running.cutover=exam.reactionConfig.initializedAt!.getTime();
        }
        if(reactionSource(exam)==='HYDRO_CONTEST') {
          await prisma.reactionConfig.update({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTING',lastError:null}});
          await consumeHydroCcsFeed(exam,controller.signal,async()=>{
            await prisma.reactionConfig.updateMany({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTED',lastError:null}});
            backoff=1000;
          });
          continue;
        }
        if(!hydroState || hydroState.cutover!==+exam.reactionConfig.initializedAt!) {
          await prisma.reactionConfig.update({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTING',lastError:null}});
          hydroState=await createHydroReactionPollState(exam);
        }
        await pollHydroReactions(exam,controller.signal,hydroState);
        await prisma.reactionConfig.updateMany({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTED',lastError:null}});
        backoff=1000;
        await wait(2000);
        continue;
      }
      const connection=await requireNovaContestEventFeed(exam);
      const base=`${connection.url}?runs=false`;
      await prisma.reactionConfig.update({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTING',lastError:null}});
      {
        // A fresh complete baseline is required on every connection. Events
        // caught up across a disconnect cannot claim historical live ranks.
        await beginReactionRankingSnapshot(prisma,examId);
        const baselineAt=new Date();
        const snapshotSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]);
        const snapshot=await fetch(`${base}&stream=false`,{headers:connection.headers,redirect:'error',signal:snapshotSignal});
        if(!snapshot.ok||!snapshot.body) {await snapshot.body?.cancel();throw new Error(`CCS_HTTP_${snapshot.status}`);}
        // Establish the cutover before applying the snapshot: a submission
        // created while the HTTP snapshot is being built is already live.
        // acceptReactionEvent ignores older source times and processes newer
        // ones atomically, so the stream replay cannot permanently swallow it.
        if(!exam.reactionConfig.initializedAt) {
          try {
            exam.reactionConfig=await prisma.reactionConfig.update({where:{examId,leaseToken:token,initializedAt:null},data:{initializedAt:baselineAt}});
            running.cutover=exam.reactionConfig.initializedAt!.getTime();
          } catch(error) {await snapshot.body.cancel();throw error;}
        }
        const rankingSnapshot:CcsEvent[]=[];
        for await(const e of readNdjson(snapshot.body,snapshotSignal)) {
          await acceptReactionEvent(exam,e,new Date());
          if((rankingEventTypes as readonly string[]).includes(e.type)) rankingSnapshot.push(e);
        }
        await completeReactionRankingSnapshot(prisma,examId,rankingSnapshot);
      }
      const response=await fetchReactionFeed(base,{headers:connection.headers,redirect:'error',signal:controller.signal});
      if(!response.ok||!response.body) {await response.body?.cancel();throw new Error(`CCS_HTTP_${response.status}`);}
      try {
        await prisma.reactionConfig.updateMany({where:{examId,leaseToken:token},data:{feedStatus:'CONNECTED',lastError:null}});
      } catch(error) {await response.body.cancel();throw error;}
      backoff=1000;
      for await(const e of readNdjson(response.body,controller.signal,120_000)) {
        await acceptReactionEvent(exam,e,new Date());
      }
      if(!controller.signal.aborted) throw new Error('CCS_STREAM_CLOSED');
    } catch(error) {
      if(controller.signal.aborted) break;
      if(!hydro) await beginReactionRankingSnapshot(prisma,examId);
      // Never persist remote bodies/URLs/Authorization in diagnostics.
      const message=error instanceof Error && /^(CCS_HTTP_\d+|HYDRO_HTTP_\d+|REACTION_HYDRO_(CCS_)?CONFIGURATION)$/.test(error.message)?error.message:hydro?'HYDRO_DISCONNECTED_OR_INVALID_RECORD':'CCS_DISCONNECTED_OR_INVALID_EVENT';
      await prisma.reactionConfig.updateMany({where:{examId,leaseToken:token},data:{feedStatus:'RECONNECTING',lastError:message}});
      await wait(backoff);backoff=Math.min(30000,backoff*2);
    }
  }
}
async function mediaJob(): Promise<boolean> {
    const examIds = [...readyExams];
    if (!examIds.length) return false;
    const now = new Date();
    const notExpired = { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
    const [ready]=await prisma.$queryRaw<{ id: string; submissionId: string; windowEnd: Date }[]>`
      SELECT r.id, r.submissionId, r.windowEnd
      FROM Reaction r JOIN ReactionConfig c ON c.examId = r.examId
      WHERE r.examId IN (${Prisma.join(examIds)})
        AND r.status = 'TAIL' AND c.leaseToken = ${token} AND c.leaseUntil > ${now}
        AND (r.expiresAt IS NULL OR r.expiresAt > ${now})
        AND TIMESTAMPADD(SECOND, GREATEST(c.uploadGraceSeconds, 25), r.windowEnd) <= ${now}
      ORDER BY r.createdAt LIMIT 1`;
    if(ready) {
      if((await prisma.reaction.updateMany({where:{...notExpired,id:ready.id,status:'TAIL',windowEnd:ready.windowEnd,exam:{reactionConfig:{leaseToken:token,leaseUntil:{gt:now}}}},data:{status:'CAPTURING'}})).count) {
        try {await captureReaction(ready.id);console.log(`[reaction] saved ${ready.submissionId}`);}
        catch(error) {const code=jobError(error,'CAPTURE_FAILED_CHECK_MEDIA_INPUTS');await prisma.reaction.updateMany({where:{id:ready.id,status:'CAPTURING'},data:{status:'FAILED',error:code,finalizedAt:new Date()}});console.error(`[reaction] capture ${ready.submissionId}: ${code}`);}
      }
      return true;
    }
    const queued=await prisma.reaction.findFirst({where:{...notExpired,examId:{in:examIds},generationStatus:'QUEUED',status:{in:['COMPLETE','PARTIAL']},exam:{reactionConfig:{leaseToken:token,leaseUntil:{gt:now}}}},orderBy:{createdAt:'asc'}});
    if(queued && (await prisma.reaction.updateMany({where:{...notExpired,id:queued.id,status:queued.status,generationStatus:'QUEUED',exam:{reactionConfig:{leaseToken:token,leaseUntil:{gt:now}}}},data:{generationStatus:'RUNNING'}})).count) {
      try {await generateStoredReaction(queued.id);console.log(`[reaction] generated ${queued.submissionId}`);}
      catch(error) {const code=jobError(error,'GENERATOR_FAILED_CHECK_INSTALLATION_OR_INPUTS');await prisma.reaction.updateMany({where:{id:queued.id,status:queued.status,generationStatus:'RUNNING'},data:{generationStatus:'FAILED',generationError:code}});console.error(`[reaction] generation ${queued.submissionId}: ${code}`);}
      return true;
    }
    return false;
}
function scheduleMediaJob(waitMs = 0) {
  if (stopped || mediaBusy || mediaWake) return;
  mediaWake = setTimeout(async () => {
    mediaWake = undefined;
    if (stopped) return;
    mediaBusy = true;
    let processed = false;
    try { processed = await mediaJob(); }
    catch { console.error('[reaction] media queue unavailable'); }
    finally { mediaBusy = false; }
    scheduleMediaJob(processed ? 0 : 2000);
  }, waitMs);
}
async function tick() {
  const exams=await prisma.exam.findMany({where:{reactionConfig:{isNot:null}},include:{reactionConfig:true}});
  const configured = new Set(exams.map(exam => exam.id));
  for (const id of readyExams) if (!configured.has(id)) readyExams.delete(id);
  for (const [id, running] of feeds) if (!configured.has(id)) running.controller.abort();
  // This revision is shared by all Nova feeds. Reading only its timestamp
  // avoids decrypting every credential for each lease refresh.
  const novaRevision = exams.some(exam => exam.reactionEnabled && exam.platform === 'NOVAJUDGE')
    ? (await prisma.systemSetting.findUnique({ where: { key: 'contest-event-feed:nova' }, select: { updatedAt: true } }))?.updatedAt.getTime()
    : undefined;
  for(const exam of exams) {
    const c=exam.reactionConfig!;
    const running=feeds.get(exam.id);
    const claimed=await prisma.reactionConfig.updateMany({where:{examId:exam.id,OR:[{leaseToken:token},{leaseUntil:null},{leaseUntil:{lt:new Date()}}]},data:{leaseToken:token,leaseUntil:new Date(Date.now()+60000)}});
    if(!claimed.count) { running?.controller.abort(); readyExams.delete(exam.id); continue; }
    if(c.leaseToken!==token || !readyExams.has(exam.id)) {
      readyExams.delete(exam.id);
      // Resume interrupted jobs after a dead worker's lease expires.
      await prisma.reaction.updateMany({where:{examId:exam.id,status:'CAPTURING'},data:{status:'TAIL'}});
      await prisma.reaction.updateMany({where:{examId:exam.id,generationStatus:'RUNNING'},data:{generationStatus:'QUEUED'}});
      await prisma.reaction.updateMany({where:{examId:exam.id,reservedBytes:{gt:0}},data:{reservedBytes:0n}});
    }
    readyExams.add(exam.id);
    if(exam.reactionEnabled && !stopped) {
      const source=eventHash([exam.platform,exam.platformBaseUrl,exam.platformContestId,
        exam.platform === 'NOVAJUDGE' ? novaRevision : exam.hydroBrowserEventFeedApiKey]);
      const cutover=c.initializedAt?.getTime() ?? null;
      if (running) {
        if (running.source !== source || running.cutover !== cutover) running.controller.abort();
      } else {
        const next: RunningFeed={controller:new AbortController(),source,cutover};
        feeds.set(exam.id,next);
        next.done=feed(exam.id,next).catch(() => console.error('[reaction] feed stopped; will retry'))
          .finally(()=>{feeds.delete(exam.id);});
      }
    }
    if(!exam.reactionEnabled) {running?.controller.abort();await prisma.reactionConfig.updateMany({where:{examId:exam.id,leaseToken:token,feedStatus:{not:'STOPPED'}},data:{feedStatus:'STOPPED'}});}
    await maintainReactionCache(exam.id, false);
    // A backlog of slow storage deletions must not hold up media jobs or leases.
    if (!deleting.has(exam.id)) {
      deleting.add(exam.id);
      void processFileDeletions({ examId: exam.id }, 100)
        .catch(() => console.error('[reaction] file deletion will retry'))
        .finally(() => deleting.delete(exam.id));
    }
  }
}
for(const signal of ['SIGINT','SIGTERM'] as const) process.on(signal,()=>{stopped=true;for(const running of feeds.values())running.controller.abort();});
console.log('[reaction] recorder started; single FFmpeg job; credentials stay server-side');
scheduleMediaJob();
let organizationSync: Promise<void> | undefined;
function checkOrganizationCatalog() {
  organizationSync ??= refreshOrganizationCatalogIfDue()
    .catch(() => console.error('[organizations] directory sync unavailable; will retry'))
    .finally(() => { organizationSync = undefined; });
}
checkOrganizationCatalog();
const catalogTimer = setInterval(checkOrganizationCatalog, 5 * 60_000);
while(!stopped) {try{await tick();}catch{console.error('[reaction] maintenance unavailable; will retry');}await delay(2000);}
clearInterval(catalogTimer);
await Promise.all([...feeds.values()].map(running => running.done));
await organizationSync;
clearTimeout(mediaWake);
while(mediaBusy) await delay(200);
await prisma.reactionConfig.updateMany({where:{leaseToken:token},data:{leaseUntil:null,leaseToken:null,feedStatus:'STOPPED'}});
await prisma.$disconnect();
