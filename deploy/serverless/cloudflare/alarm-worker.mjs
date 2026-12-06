import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers';
import app, { approvedSources, scheduledTask, tasksByCron } from './orchestrator.mjs';
import { parseAtom, Pipeline } from './pipeline.mjs';
import { archiveClient } from './credentials.mjs';
import { ArchiveOutbox } from './cos-archive.mjs';
import { translateOneViaSiwc } from './siwc-inference.mjs';
import { receiveNewsletter } from './newsletters.mjs';
import { archiveArticleMedia, importArticleMedia } from './media-queue.mjs';
export { SiwcSession } from './siwc-session.mjs';

const roles = Object.freeze({fetch: '*/2 * * * *', archive: '* * * * *', backup: '1-59/2 * * * *',translation:null});
const intervals = Object.freeze({fetch: 120_000, archive: 60_000, backup: 120_000,translation:240_000});
const translationQuotaDelay = 60 * 60_000;

function safeRoles(initial = []) {
  if (!Array.isArray(initial) || initial.length > Object.keys(roles).length || initial.some(role => !Object.hasOwn(roles, role))) {
    throw new Error('invalid-schedule-role');
  }
  return [...new Set(initial)];
}

async function translateNext(env, reportModel = false, contentHash = null) {
  if (env.TRANSLATION_ENABLED !== 'yes' || env.SIWC_ENABLED !== 'yes' || !env.SIWC_SESSION) return {status:'disabled'};
  const pipeline=new Pipeline(env.STATE,env.ATOMS);
  const [control]=await pipeline.sql("SELECT paused FROM dp_control WHERE role='translation'");
  if (control?.paused!==0) return {status:'paused'};
  if (!(await pipeline.sql("SELECT 1 FROM dp_translation WHERE state='ready' AND next_attempt_ms<=? AND (? IS NULL OR content_hash=?) LIMIT 1",
    Date.now(),contentHash,contentHash)).length) return {status:'idle'};
  const grant=await env.SIWC_SESSION.getByName('owner').forScheduledTranslation();
  if (grant.status!=='ready') return {status:grant.status};
  const result=await translateOneViaSiwc(pipeline,{...grant,locale:env.SIWC_TRANSLATION_LOCALE,
    contentHash,retryTransient:true,explainFailures:reportModel});
  if (result.status==='authorization-required') {
    await pipeline.sql("UPDATE dp_control SET paused=1 WHERE role='translation'");
  }
  return reportModel ? {...result,model:grant.model} : result;
}

export class PersonalRssAlarm extends DurableObject {
  async storeNewsletter({to,from,rawSize,raw,date}) {
    let rejection = null;
    const headers = new Headers(date ? {date} : undefined);
    await receiveNewsletter({to,from,rawSize,raw,headers,setReject(reason) { rejection=reason; }},this.env);
    return rejection;
  }

  async repairTranslation(contentHash) {
    return translateNext(this.env,true,contentHash);
  }

  async checkRsshubSource(url) {
    const response=await this.env.RSSHUB.fetch(url);
    if (!response.ok) return {httpCode:response.status};
    try {
      return {httpCode:response.status,entries:parseAtom(await response.text()).items.length};
    } catch {
      return {httpCode:response.status,invalidAtom:true};
    }
  }

  async tick(cron, scheduledTime, manualRun) {
    if (this.running) return {busy:true};
    this.running = true;
    try {
      return await scheduledTask({cron,scheduledTime},this.env,{manualRun});
    } finally {
      this.running = false;
    }
  }

  async tickMedia() {
    if (this.running) return {busy:true};
    this.running = true;
    try {
      return await archiveArticleMedia(this.env,{scan:true});
    } finally {
      this.running = false;
    }
  }

  async start(role) {
    if (!Object.hasOwn(roles, role)) throw new Error('invalid-schedule-role');
    const current = await this.ctx.storage.get('role');
    if (current && current !== role) throw new Error('schedule-role-mismatch');
    // Schedule only when unarmed. A repeated operator invocation does not
    // restart a bounded operation or replace an already pending alarm.
    await this.ctx.storage.put('role', role);
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1_000);
    return {armed:true, role};
  }

  async stop() {
    await this.ctx.storage.delete('role');
    await this.ctx.storage.deleteAlarm();
    return {armed:false};
  }

  async status() {
    const role = await this.ctx.storage.get('role');
    return {armed: !!role && await this.ctx.storage.getAlarm() !== null, role:role ?? null};
  }

  async translationStatus() {
    return await this.ctx.storage.get('lastTranslation') ?? null;
  }

  async alarm() {
    const role = await this.ctx.storage.get('role');
    if (!role || this.env.SCHEDULE_ENABLED !== 'yes') return;
    const now = Date.now();
    // Arm the next run before downstream I/O, so an outage or CPU exception
    // cannot exhaust alarm retries and permanently stop the scheduler.
    await this.ctx.storage.setAlarm(now + intervals[role]);
    if (role==='translation') {
      const {status,model}=await translateNext(this.env,true);
      if (status==='usage-limited' && await this.ctx.storage.get('role')===role) {
        await this.ctx.storage.setAlarm(Date.now()+translationQuotaDelay);
      }
      if (status==='archive-queued') await this.ctx.storage.put('lastTranslation',{model,completedAt:Date.now()});
      const failure=['archive-queued','idle','paused'].includes(status) ? null : status;
      await new Pipeline(this.env.STATE,this.env.ATOMS).sql(`
        INSERT INTO dp_scheduler_status(role,last_attempt_ms,last_success_ms,last_error) VALUES('translation',?,?,?)
        ON CONFLICT(role) DO UPDATE SET last_attempt_ms=excluded.last_attempt_ms,
          last_success_ms=COALESCE(excluded.last_success_ms,dp_scheduler_status.last_success_ms),last_error=excluded.last_error`,
        now,status==='archive-queued' ? now : null,failure);
      return;
    }
    await this.tick(roles[role],now);
  }
}

// Accessible solely as a named internal service binding. The subscription
// hostname and executor HTTP endpoint never expose these administration calls.
export class ScheduleControl extends WorkerEntrypoint {
  async start(requestedRoles) {
    if (this.env.SCHEDULE_ENABLED !== 'yes') throw new Error('scheduler-disabled');
    const list = safeRoles(requestedRoles);
    return Promise.all(list.map(role => this.env.SCHEDULE_ALARM.getByName(role).start(role)));
  }

  async stop(requestedRoles) {
    const list = safeRoles(requestedRoles);
    return Promise.all(list.map(role => this.env.SCHEDULE_ALARM.getByName(role).stop()));
  }

  async status(requestedRoles) {
    const list = safeRoles(requestedRoles);
    return Promise.all(list.map(role => this.env.SCHEDULE_ALARM.getByName(role).status()));
  }
}

// Available only through an explicit service binding. The HTTP entrypoint and
// scheduled fetch do not accept or store ChatGPT credentials.
export class SiwcTranslationControl extends WorkerEntrypoint {
  async installGrant(grant) {
    if (this.env.SIWC_ENABLED!=='yes' || !this.env.SIWC_SESSION) return {status:'disabled'};
    return this.env.SIWC_SESSION.getByName('owner').install(grant);
  }

  async translateNext() { return translateNext(this.env); }

  async translateOne(accessToken, expiresAt) {
    if (this.env.TRANSLATION_ENABLED !== 'yes' || this.env.SIWC_ENABLED !== 'yes') return {status:'disabled'};
    const pipeline = new Pipeline(this.env.STATE, this.env.ATOMS);
    return translateOneViaSiwc(pipeline, {accessToken, expiresAt, model:this.env.SIWC_MODEL,locale:this.env.SIWC_TRANSLATION_LOCALE});
  }
}

async function activateTranslation(env, encrypted, instanceId) {
  if (env.SCHEDULE_ENABLED!=='yes' || env.TRANSLATION_ENABLED!=='yes' || env.SIWC_ENABLED!=='yes' ||
      !/^[a-f0-9]{64}$/i.test(env.SIWC_BOOTSTRAP_KEY??'')) return {status:'disabled'};
  if (typeof encrypted?.data!=='string' || encrypted.data.length>48000 ||
      typeof encrypted?.iv!=='string' || encrypted.iv.length!==16) return {status:'invalid-envelope'};
  let payload;
  try {
    const raw=Uint8Array.from(env.SIWC_BOOTSTRAP_KEY.match(/../g),byte=>parseInt(byte,16));
    const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['decrypt']);
    const bytes=value=>Uint8Array.from(atob(value),char=>char.charCodeAt(0));
    const aad=new TextEncoder().encode(`personal-rss:siwc-bootstrap:${instanceId}`);
    const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(encrypted.iv),additionalData:aad},key,bytes(encrypted.data));
    payload=JSON.parse(new TextDecoder().decode(clear));
  } catch { return {status:'invalid-envelope'}; }
  const now=Date.now();
  if (!Number.isSafeInteger(payload?.validUntil) || payload.validUntil<=now || payload.validUntil>now+300000) {
    return {status:'expired-envelope'};
  }
  const session=env.SIWC_SESSION.getByName('owner');
  const installed=await session.install(payload.grant,instanceId);
  if (!['installed','already-installed'].includes(installed.status)) return installed;
  const {status,renewed,expiresAt}=await session.forTranslation();
  if (status!=='ready' && status!=='refresh-backoff') return {status};
  await new Pipeline(env.STATE,env.ATOMS).sql(`
    INSERT INTO dp_control(role,paused) VALUES('translation',0) ON CONFLICT(role) DO UPDATE SET paused=0`);
  const {armed}=await env.SCHEDULE_ALARM.getByName('translation').start('translation');
  return {status,renewed:renewed===true,expiresAt:expiresAt??null,armed};
}

// Started from the Cloudflare control plane for an initial run or recovery.
async function translateAuthorizedArticle(env, encrypted, onlySources, {model,reasoningEffort} = {}) {
  if (!/^[a-f0-9]{64}$/i.test(env.SIWC_SAMPLE_KEY??'') ||
      typeof encrypted?.data!=='string' || typeof encrypted?.iv!=='string' ||
      encrypted.data.length>24000 || env.TRANSLATION_ENABLED !== 'yes') return {status:'disabled'};
  const raw = Uint8Array.from(env.SIWC_SAMPLE_KEY.match(/../g), b=>parseInt(b,16));
  const key = await crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['decrypt']);
  const bytes = value=>Uint8Array.from(atob(value), c=>c.charCodeAt(0));
  const clear = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(encrypted.iv),
    additionalData:new TextEncoder().encode('personal-rss:translation-sample')},key,bytes(encrypted.data));
  const grant = JSON.parse(new TextDecoder().decode(clear));
  const pipeline = new Pipeline(env.STATE,env.ATOMS);
  const [article] = await pipeline.sql(`
    SELECT t.content_hash FROM dp_translation t
      JOIN dp_revision r ON r.content_hash=t.content_hash
      JOIN dp_feed f ON f.handle=r.feed
      JOIN dp_item i ON i.feed=r.feed AND i.wire_id=r.wire_id
      JOIN json_each(?) AS modes ON modes.key=f.source_ref AND modes.value='translate'
    WHERE t.state='ready' AND f.enabled=1 AND f.restore_session IS NULL
      AND (? IS NULL OR f.source_ref IN (SELECT value FROM json_each(?)))
    ORDER BY EXISTS (SELECT 1 FROM dp_revision related JOIN dp_translation complete ON complete.content_hash=related.content_hash
      WHERE related.feed=f.handle AND complete.state='done'),
      (SELECT COUNT(*) FROM dp_revision related
      JOIN dp_translation attempted ON attempted.content_hash=related.content_hash AND attempted.state<>'ready'
      WHERE related.feed=f.handle), i.published DESC, t.rowid LIMIT 1`,
    JSON.stringify(env.PUBLISH_SOURCES??{}),onlySources,onlySources);
  if (!article) return {status:'idle'};
  const result = await translateOneViaSiwc(pipeline,{
    accessToken:grant.accessToken,expiresAt:grant.expiresAt,model:model??env.SIWC_MODEL,
    locale:env.SIWC_TRANSLATION_LOCALE,contentHash:article.content_hash,reasoningEffort,explainFailures:true,
  });
  if (result.status!=='archive-queued') return result;
  const [translation] = await pipeline.sql('SELECT output_key FROM dp_translation WHERE content_hash=?',article.content_hash);
  const archive = await archiveClient(env);
  const saved = await new ArchiveOutbox(pipeline,archive).drainOne(translation.output_key);
  return saved.verified ? {status:'translated-and-archived'} : result;
}

export class FeedRefresh extends WorkflowEntrypoint {
  async run(event, step) {
    if (event.payload?.repairTranslation !== undefined) {
      const hash=event.payload.repairTranslation;
      if (typeof hash!=='string' || !/^[a-f0-9]{64}$/.test(hash)) return {status:'invalid-content-hash'};
      return step.do('translate one queued article',
        {retries:{limit:0,delay:'1 second',backoff:'constant'},timeout:'12 minutes'},
        () => this.env.SCHEDULE_ALARM.getByName('repair-'+hash).repairTranslation(hash));
    }
    if (event.payload?.translationStatus===true) {
      return step.do('read translation status',async () => ({
        selection:this.env.SIWC_MODEL_SELECTION??'fixed',
        configuredModel:this.env.SIWC_MODEL??null,
        lastTranslation:await this.env.SCHEDULE_ALARM.getByName('translation').translationStatus(),
      }));
    }
    if (event.payload?.siwcBootstrap) {
      return step.do('activate private translation schedule',
        {retries:{limit:0,delay:'1 second',backoff:'constant'},timeout:'1 minute'}, () =>
          activateTranslation(this.env,event.payload.siwcBootstrap,event.instanceId));
    }
    if (event.payload?.translationSample) {
      return step.do('translate one public article', {retries:{limit:0,delay:'1 second',backoff:'constant'},timeout:'5 minutes'}, ()=>
        translateAuthorizedArticle(this.env,event.payload.translationSample,JSON.stringify(['publisher-axios'])));
    }
    if (event.payload?.translationBatch) {
      const {credential,limit,sources,model,reasoningEffort} = event.payload.translationBatch;
      if (!Number.isInteger(limit) || limit<1 || limit>32) return {status:'invalid-batch-size'};
      if (sources !== undefined && (!Array.isArray(sources) || sources.length>24 ||
          sources.some(ref=>this.env.PUBLISH_SOURCES?.[ref]!=='translate'))) {
        return {status:'invalid-batch-sources'};
      }
      if (reasoningEffort !== undefined && reasoningEffort !== 'low') {
        return {status:'invalid-reasoning-effort'};
      }
      if (model !== undefined && model !== this.env.SIWC_BATCH_FALLBACK_MODEL) {
        return {status:'invalid-batch-model'};
      }
      const onlySources = sources ? JSON.stringify(sources) : null;
      const counts = {};
      for (let i=0; i<limit; i++) {
        const {status,reason} = await step.do(`translate article ${i+1}`,
          {retries:{limit:0,delay:'1 second',backoff:'constant'},timeout:'8 minutes'}, ()=>
            translateAuthorizedArticle(this.env,credential,onlySources,{model,reasoningEffort}));
        const outcome = reason ? status+':'+reason : status;
        counts[outcome] = (counts[outcome]??0)+1;
        if (!['translated-and-archived','archive-queued','input-needs-review','held-for-review'].includes(status)) break;
      }
      return counts;
    }
    if (this.env.SCHEDULE_ENABLED !== 'yes') return {enabled:false};
    if (event.payload?.mediaManifest !== undefined) {
      const key=event.payload.mediaManifest;
      if (typeof key!=='string'||!/^o\/[a-f0-9]{64}$/.test(key)) return {status:'invalid-media-manifest'};
      return step.do('import private article image manifest',
        {retries:{limit:1,delay:'2 seconds',backoff:'constant'},timeout:'3 minutes'},
        ()=>importArticleMedia(this.env,key));
    }
    if (event.payload?.mediaBatch !== undefined) {
      const limit=event.payload.mediaBatch;
      if (!Number.isInteger(limit)||limit<1||limit>24) return {status:'invalid-batch-size'};
      const totals={claimed:0,saved:0,retry:0,failed:0,bytes:0};
      for (let i=0;i<limit;i++) {
        const result=await step.do('archive image batch '+(i+1),
          {retries:{limit:0,delay:'1 second',backoff:'constant'},timeout:'3 minutes'},
          ()=>archiveArticleMedia(this.env));
        if (!result.claimed) break;
        for (const field of Object.keys(totals)) totals[field]+=result[field];
      }
      return totals;
    }
    if (event.payload?.checkSources === true) {
      const sources = Object.entries(approvedSources(this.env.RSSHUB_ROUTES));
      const results = {};
      for (const [ref,url] of sources) {
        results[ref] = await step.do(`check ${ref}`, () =>
          this.env.SCHEDULE_ALARM.getByName('source-check').checkRsshubSource(url));
      }
      return results;
    }
    if (event.payload?.refreshBatch !== undefined) {
      const limit = event.payload.refreshBatch;
      if (!Number.isInteger(limit) || limit<1 || limit>32) return {status:'invalid-batch-size'};
      const counts = {fetchAttempts:0, archived:0, published:0};
      for (let i=0; i<limit; i++) {
        const run = 'workflow:'+event.instanceId+':'+i;
        const fetchResult = await step.do(`fetch due source ${i+1}`,
          {retries:{limit:10,delay:'2 seconds',backoff:'constant'}}, async () => {
            const result=await this.env.SCHEDULE_ALARM.getByName('fetch').tick(roles.fetch,Date.now(),run);
            if (result.busy) throw Error('fetch-busy');
            return result;
          });
        const archiveResult = await step.do(`archive and publish ${i+1}`,
          {retries:{limit:10,delay:'2 seconds',backoff:'constant'}}, async () => {
            const result=await this.env.SCHEDULE_ALARM.getByName('archive').tick(roles.archive,Date.now(),run);
            if (result.busy) throw Error('archive-busy');
            return result;
          });
        if (fetchResult.ran) counts.fetchAttempts++;
        if (archiveResult.verified) counts.archived++;
        if (archiveResult.publication === 'published') counts.published++;
        if (fetchResult.idle && !archiveResult.ran && archiveResult.publication === 'idle') break;
      }
      return counts;
    }
    const fetchResult = await step.do('fetch one due source', () =>
      this.env.SCHEDULE_ALARM.getByName('fetch').tick(roles.fetch,Date.now()));
    const archiveResult = await step.do('archive and publish', () =>
      this.env.SCHEDULE_ALARM.getByName('archive').tick(roles.archive,Date.now()));
    return {fetch:fetchResult,archive:archiveResult};
  }
}

export default {
  fetch: app.fetch,
  async email(message,env) {
    const rejection = await env.SCHEDULE_ALARM.getByName('newsletter').storeNewsletter({
      to:message.to,from:message.from,rawSize:message.rawSize,raw:message.raw,date:message.headers.get('date'),
    });
    if (rejection) message.setReject(rejection);
  },
  async scheduled(controller,env,ctx) {
    const role = tasksByCron[controller.cron];
    if (Object.hasOwn(tasksByCron,controller.cron) && env.SCHEDULE_ENABLED === 'yes') {
      ctx.waitUntil(env.SCHEDULE_ALARM.getByName(role).tick(controller.cron,controller.scheduledTime));
      if (role==='archive' && env.MEDIA_ENABLED==='yes') {
        ctx.waitUntil(env.SCHEDULE_ALARM.getByName('media').tickMedia());
      }
    }
  },
};
