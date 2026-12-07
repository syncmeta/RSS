import {Pipeline} from './pipeline.mjs';
import {transformResponse} from './adapters.mjs';
import {ArchiveOutbox,archiveWorkDue} from './cos-archive.mjs';
import {archiveClient} from './credentials.mjs';
import {publishNextFeed} from './cos-publication.mjs';
import feedArtwork from './feed-artwork.json' with {type:'json'};
import {beginPagedBackup,pagedBackupStep} from './paged-backup.mjs';

const dayMs=86400000;
function integer(value,fallback,min,max){const n=Number(value??fallback);if(!Number.isInteger(n)||n<min||n>max)throw Error('scheduler-config');return n;}
export async function runTick(controller,env,deps={}) {
 if(env.SCHEDULE_ENABLED!=='yes')return {enabled:false};
 const role=env.TASK_ROLE;
 if(!['fetch','archive','backup'].includes(role))throw Error('scheduler-role');
 const now=deps.now??(()=>Date.now()),time=now(),day=Math.floor(time/dayMs),slot=Math.floor(Number(controller.scheduledTime??time)/60000);
 if(!Number.isSafeInteger(slot)||slot<0)throw Error('scheduler-time');
 const interval=integer(env.FETCH_INTERVAL_HOURS,4,4,168)*3600000;
 const sourceModes=env.COS_PUBLISH_ENABLED==='yes'?env.PUBLISH_SOURCES:null;
 if(sourceModes&&Object.values(sourceModes).some(mode=>!['original','translate'].includes(mode)))throw Error('publication-mode');
 const p=new Pipeline(env.STATE,env.ATOMS,{now,intervalMs:interval,enabledOnly:true,fetchSource:deps.fetchSource??fetch,transformResponse:deps.transformResponse??transformResponse,additionalSources:deps.additionalSources,queueTranslations:env.TRANSLATION_ENABLED==='yes',translationSources:sourceModes?Object.keys(sourceModes).filter(ref=>sourceModes[ref]==='translate'):null});
 const daily=integer(env.DAILY_JOB_LIMIT,role==='fetch'?426:role==='archive'?1200:1440,1,10000);
 const backlogMax=integer(env.MAX_UNARCHIVED_OBJECTS,100,1,1000);
 const control=(await p.sql('SELECT paused FROM dp_control WHERE role=?',role))[0];
 if(!control||control.paused!==0)return {enabled:true,paused:true};
 // Persist deduplication before I/O. A crash may skip one tick, while the
 // underlying fetch/archive lease is recovered on a later unique tick.
 const admitted=await p.sql('INSERT OR IGNORE INTO dp_tick(id,created_ms) VALUES(?,?) RETURNING id',role+':'+(deps.manualRun??slot),time);
 if(!admitted.length)return {enabled:true,duplicate:true};
 if(time%dayMs<60000){await p.sql('DELETE FROM dp_tick WHERE created_ms<?',time-7*dayMs);await p.sql('DELETE FROM dp_run_counter WHERE day<?',day-90);}
 const reserve=async()=>!!(await p.sql('INSERT INTO dp_run_counter(day,role,used) VALUES(?,?,1) ON CONFLICT(day,role) DO UPDATE SET used=used+1 WHERE used<? RETURNING used',day,role,daily)).length;
 await p.sql('INSERT INTO dp_scheduler_status(role,last_attempt_ms) VALUES(?,?) ON CONFLICT(role) DO UPDATE SET last_attempt_ms=excluded.last_attempt_ms',role,time);
 let result;
 try {
  if(role==='fetch'){
   // All nonacknowledged rows count, including dead/denied. Never clear them
   // or continue filling disk indefinitely when archive credentials fail.
   const count=(await p.sql("SELECT count(*) AS n FROM (SELECT 1 FROM dp_archive WHERE state IN ('ready','running','dead') LIMIT ?)",backlogMax))[0].n;
   if(count>=backlogMax)result={backpressure:true};
   else {
    const feed=(await p.sql("SELECT f.handle FROM dp_feed f LEFT JOIN dp_job j ON j.feed=f.handle WHERE f.enabled=1 AND f.restore_session IS NULL AND (j.feed IS NULL OR (j.state='done' AND j.next_ms<=?)) ORDER BY COALESCE(j.next_ms,0),f.handle LIMIT 1",time))[0];
    const queued=(await p.sql("SELECT 1 FROM dp_job j JOIN dp_feed f ON f.handle=j.feed WHERE f.enabled=1 AND f.restore_session IS NULL AND j.attempts<5 AND ((j.state='ready' AND j.next_ms<=?) OR (j.state='running' AND j.lease_until<=?)) LIMIT 1",time,time))[0];
    if(!feed&&!queued)result={idle:true};
    else if(!await reserve())result={capped:true};
    else{if(feed)await p.schedule(feed.handle,time);result=await p.runOne();}
   }
  } else {
   if(role==='archive'){
    const publicationPaused=sourceModes&&(await p.sql("SELECT paused FROM dp_control WHERE role='publication'"))[0]?.paused===1;
    const publish=sourceModes&&!publicationPaused;
    const due=await archiveWorkDue(p,time);
    if(!due&&!publish)result={idle:true};else if(due&&!await reserve())result={capped:true};
    else{
     const archive=await archiveClient(env,{fetchImpl:deps.cosFetch??fetch,now});
     result=due?await new ArchiveOutbox(p,archive).drainOne():{};
     if(publish)Object.assign(result,await publishNextFeed(p,archive,sourceModes,{
      reserve:due?undefined:reserve,artwork:env.PUBLISH_ARTWORK??feedArtwork,
      mediaOrigin:env.MEDIA_ENABLED==='yes'?env.COS_PUBLIC_ORIGIN:undefined,publicOrigin:env.COS_PUBLIC_ORIGIN}));
    }
    if(publicationPaused)result.publication='paused';
   }
   else {
    // Finish the previous frozen cut before starting a new UTC-day backup.
    const pending=(await p.sql("SELECT id FROM dp_backup_session WHERE json_extract(checkpoint,'$.phase')<>'sealed' ORDER BY rowid LIMIT 1"))[0];
    const id=pending?.id??'scheduled-day-'+day;
    const today=(await p.sql('SELECT id FROM dp_backup_session WHERE id=?',id))[0];
    const hour=integer(env.BACKUP_START_UTC_HOUR,2,0,23);
    if(!pending&&(today||time%dayMs<hour*3600000))result={idle:true};
    else if(!await reserve())result={capped:true};
    else{const archive=await archiveClient(env,{fetchImpl:deps.cosFetch??fetch,now});await beginPagedBackup(p,id);const step=await pagedBackupStep(p,archive,id);result={backup_step:true,sealed:step.done};} // No private manifest key in status.
   }
  }
  const error=result.failed||(result.phase ? [result.error,result.phase,result.status].filter(Boolean).join(':') : result.error)
    ||(result.backpressure?'archive-backpressure':null)||(result.capped?'daily-cap':null);
  await p.sql('UPDATE dp_scheduler_status SET last_success_ms=CASE WHEN ? IS NULL THEN ? ELSE last_success_ms END,last_error=? WHERE role=?',error,time,error,role);
  return {enabled:true,...result};
 } catch (error) {
  // Only publish fixed error codes. Exceptions may contain private input.
  const known=new Set(['archive-key','parse','integrity','retry','denied','storage',
    'publication-input','publication-write','publication-readback','publication-source-integrity',
    'publication-translation-integrity','publication-history-integrity','publication-projection-parse',
    'publication-source-read','publication-previous-read','publication-history-read','publication-archive-write',
    'publication-feed-write']);
  const failed=known.has(error?.message)?error.message:'configuration-or-task-failure';
  const cause=error.cause;
  const diagnostic=cause?.phase ? [failed,cause.phase,cause.status].filter(Boolean).join(':') : failed;
  await p.sql('UPDATE dp_scheduler_status SET last_error=? WHERE role=?',diagnostic,role);
  return {enabled:true,failed};
 }
}

export default {
 async fetch(){return new Response(null,{status:404,headers:{'cache-control':'no-store'}});},
 async scheduled(controller,env,ctx){ctx.waitUntil(runTick(controller,env));}
};
