import test from 'node:test';import assert from 'node:assert/strict';import {readFile,writeFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';import {build} from 'esbuild';
import {gunzipSync} from 'node:zlib';
import {Pipeline,hash,parseAtom} from './pipeline.mjs';import worker,{runTick} from './scheduler.mjs';import {prefixPolicy,archiveClient} from './credentials.mjs';import {renderConfigs} from './render-config.mjs';import {mockCos} from './mock-cos.mjs';
const atom='<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:synthetic</id><updated>2026-12-05T00:00:00Z</updated><entry><id>urn:stable:cron</id><title>Public sample</title><updated>2026-12-05T00:00:00Z</updated></entry></feed>';
test('bounded cron, backpressure, credential rotation and private reader contract',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({name:'scheduler-local',host:'127.0.0.1',modules:true,script:'export default {fetch(){return new Response(null,{status:404})}}',compatibilityDate:'2026-12-05',d1Databases:{STATE:'cron-state'},r2Buckets:{ATOMS:'cron-atoms'},telemetry:{enabled:false}}));
 const receipt={context:'local-miniflare-plus-mock-COS',real_cos_requests:0,cloud_mutations:0};
 try{
  const STATE=await mf.getD1Database('STATE'),ATOMS=await mf.getR2Bucket('ATOMS');await STATE.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));let clock=2000000000000,sourceFails=false,sourceCalls=0;
  const env={STATE,ATOMS,SCHEDULE_ENABLED:'no',TASK_ROLE:'fetch',FETCH_INTERVAL_HOURS:'4',MAX_UNARCHIVED_OBJECTS:'100',DAILY_JOB_LIMIT:'426',COS_APPID:'1250000000',COS_BUCKET:'synthetic-1250000000',COS_PREFIX:'0123456789abcdef/',COS_ACTIVE_SLOT:'A',COS_PERSISTENT_AUTH_APPROVED:'yes',COS_PRIVATE_VERIFIED:'yes',COS_VERSIONING_DISABLED_VERIFIED:'yes'};
  env.COS_SCOPE_SHA256=await hash(JSON.stringify(prefixPolicy({appid:env.COS_APPID,bucket:env.COS_BUCKET,prefix:env.COS_PREFIX})));
  const a={kind:'scoped-cam-key',principalClass:'dedicated-subuser',scopeSha256:env.COS_SCOPE_SHA256,id:'synthetic-A',key:'synthetic-key-A-no-permission'},b={...a,id:'synthetic-B',key:'synthetic-key-B-no-permission'};env.ARCHIVE_KEY_A=JSON.stringify(a);env.ARCHIVE_KEY_B=JSON.stringify(b);
  const m=mockCos({credentialsList:[a,b]}),deps={now:()=>clock,fetchSource:async()=>{sourceCalls++;return sourceFails?new Response(null,{status:500}):new Response(atom,{headers:{etag:'"source"'}});},cosFetch:m.fetchImpl};const p=new Pipeline(STATE,ATOMS,{now:()=>clock});const handle='d'.repeat(32),token='t'.repeat(43);await p.addFeed(handle,'codex-public-atom',await hash(token));
  const tick=()=>({scheduledTime:clock});assert.deepEqual(await runTick(tick(),env,deps),{enabled:false});assert.equal(sourceCalls,0);
  const pending=[];await worker.scheduled(tick(),env,{waitUntil:p=>pending.push(p)});await Promise.all(pending);assert.equal(sourceCalls,0);
  env.SCHEDULE_ENABLED='yes';assert.equal((await runTick(tick(),env,deps)).paused,true);assert.equal(sourceCalls,0);for(const role of ['fetch','archive','backup'])await p.sql('INSERT INTO dp_control(role,paused) VALUES(?,0)',role);assert.equal((await runTick(tick(),env,deps)).idle,true);assert.equal(sourceCalls,0);await p.sql('UPDATE dp_feed SET enabled=1 WHERE handle=?',handle);clock+=60000;
  assert.equal((await runTick(tick(),env,deps)).entries,1);assert.equal((await runTick(tick(),env,deps)).duplicate,true);assert.equal(sourceCalls,1);clock+=60000;assert.equal((await runTick(tick(),env,deps)).idle,true);assert.equal(sourceCalls,1);
  const url='https://private.invalid/'+handle+'/'+token;const before=await p.read(new Request(url)),body=await before.text(),etag=before.headers.get('etag');assert.equal(body,atom);
  env.TASK_ROLE='archive';m.setDeny(true);assert.equal((await runTick(tick(),env,deps)).error,'denied');assert.equal(await (await p.read(new Request(url))).text(),body);m.setDeny(false);
  env.MAX_UNARCHIVED_OBJECTS='1';env.TASK_ROLE='fetch';clock+=4*3600000+60000;assert.equal((await runTick(tick(),env,deps)).backpressure,true);assert.equal(sourceCalls,1);env.MAX_UNARCHIVED_OBJECTS='100';
  // New verified slot, explicit operator rerun of only denied jobs. No auto key fallback.
  env.COS_ACTIVE_SLOT='B';env.TASK_ROLE='archive';await p.sql("UPDATE dp_archive SET state='ready',attempts=0,next_ms=0,error=NULL WHERE state='dead' AND error='denied'");
  clock+=60000;assert.equal((await runTick(tick(),env,deps)).verified,true);clock+=60000;assert.equal((await runTick(tick(),env,deps)).verified,true);assert.equal(m.counts.accepted,2);
  const newest=m.capture.at(-1).options.headers.authorization;assert.ok(newest.includes('q-ak=synthetic-B'));assert.ok(!m.capture.at(-1).options.headers['x-cos-security-token']);
  await assert.rejects(archiveClient({...env,COS_PERSISTENT_AUTH_APPROVED:'no'},{fetchImpl:m.fetchImpl}),/not-authorized/);await assert.rejects(archiveClient({...env,ARCHIVE_KEY_B:JSON.stringify({...b,principalClass:'master'})},{fetchImpl:m.fetchImpl}),/scope/);await assert.rejects(archiveClient({...env,ARCHIVE_KEY_B:JSON.stringify({...b,scopeSha256:'0'.repeat(64)})},{fetchImpl:m.fetchImpl}),/scope/);
  const denied=await p.read(new Request(url.replace(token,'x'.repeat(43))));assert.equal(denied.status,404);assert.equal(await denied.text(),'');const cond=await p.read(new Request(url,{headers:{'if-none-match':etag}}));assert.equal(cond.status,304);assert.equal(await cond.text(),'');const head=await p.read(new Request(url,{method:'HEAD'}));assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(head.headers.get('cache-control'),'no-store');
  env.TASK_ROLE='fetch';sourceFails=true;clock+=60000;assert.equal((await runTick(tick(),env,deps)).failed,'network');assert.equal(await (await p.read(new Request(url))).text(),body);
  await p.sql('UPDATE dp_feed SET enabled=0 WHERE handle=?',handle);clock+=60000;const callsBefore=sourceCalls;assert.equal((await runTick(tick(),env,deps)).idle,true);assert.equal(sourceCalls,callsBefore);
  env.TASK_ROLE='backup';env.DAILY_JOB_LIMIT='1440';let sealed=false;for(let i=0;i<30;i++){clock+=60000;const r=await runTick(tick(),env,deps);if(r.sealed){sealed=true;break;}}assert.equal(sealed,true);
  const count=(await p.sql('SELECT count(*) AS n FROM dp_backup_session'))[0].n;clock+=60000;assert.equal((await runTick(tick(),env,deps)).idle,true);assert.equal((await p.sql('SELECT count(*) AS n FROM dp_backup_session'))[0].n,count);
  env.TASK_ROLE='fetch';env.DAILY_JOB_LIMIT='1';sourceFails=false;await p.sql("UPDATE dp_feed SET enabled=1 WHERE handle=?",handle);await p.sql("UPDATE dp_job SET state='done',next_ms=0 WHERE feed=?",handle);await p.sql('INSERT OR REPLACE INTO dp_run_counter(day,role,used) VALUES(?,?,?)',Math.floor(clock/86400000),'fetch',1);clock+=60000;const previous=sourceCalls;assert.equal((await runTick(tick(),env,deps)).capped,true);assert.equal(sourceCalls,previous);
  await p.sql('UPDATE dp_control SET paused=1 WHERE role=?','fetch');clock+=60000;assert.equal((await runTick(tick(),env,deps)).paused,true);assert.equal(sourceCalls,previous);
  const scope=await hash(JSON.stringify(prefixPolicy({appid:env.COS_APPID,bucket:env.COS_BUCKET,prefix:env.COS_PREFIX,publishFeeds:true})));
  const publishing={...env,TASK_ROLE:'archive',DAILY_JOB_LIMIT:'1200',COS_PUBLISH_ENABLED:'yes',COS_PUBLIC_ORIGIN:'https://feeds.example.com',PUBLISH_SOURCES:{'codex-public-atom':'original'},
    PUBLISH_ARTWORK:{'codex-public-atom':{title:'订阅名称',homepage:'https://publisher.invalid/',icon:'https://cdn.invalid/icon.png',logo:'https://cdn.invalid/logo.png'}},
    COS_SCOPE_SHA256:scope,ARCHIVE_KEY_B:JSON.stringify({...b,scopeSha256:scope})};
  const published=new Map();
  const publishedDeps={...deps,cosFetch:function (url,options) {
    const path=new URL(url).pathname;
    if (!path.startsWith('/feeds/')) return deps.cosFetch(url,options);
    if (options.method==='PUT') {
      assert.equal(options.headers['content-encoding'],'gzip');
      published.set(path,options.body);return new Response(null,{status:200});
    }
    return new Response(published.get(path),{status:published.has(path)?200:404});
  }};
  const extra='archived while publication is paused',extraHash=await hash(extra),extraKey='o/'+extraHash;
  await p.put(extraKey,extra);
  await p.sql('INSERT INTO dp_archive(object_key,sha256) VALUES(?,?)',extraKey,extraHash);
  await p.sql("INSERT INTO dp_control(role,paused) VALUES('publication',1)");
  clock+=60000;
  const held=await runTick(tick(),publishing,publishedDeps);
  assert.equal(held.publication,'paused');assert.equal(held.verified,true);assert.equal(published.size,0);
  await p.sql("UPDATE dp_control SET paused=0 WHERE role='publication'");
  clock+=60000;
  assert.equal((await runTick(tick(),publishing,publishedDeps)).publication,'published');
  assert.equal(published.size,1);
  const publishedBody=gunzipSync([...published.values()][0]).toString();
  const {root}=parseAtom(publishedBody);
  assert.equal(root.title,'订阅名称');
  assert.equal(root.entry.title,'Public sample');
  assert.match(publishedBody,/<link rel="alternate" href="https:\/\/publisher.invalid\/"\/>/);
  const self=root.link.find(link=>link['@_rel']==='self');
  assert.equal(new URL(self['@_href']).pathname,[...published.keys()][0]);
  const [projection]=await p.sql('SELECT object_key FROM dp_publication WHERE feed=?',handle);
  assert.ok(!(await p.get(projection.object_key)).includes(self['@_href']));
  assert.equal(root.icon,'https://cdn.invalid/icon.png');
  assert.equal(root.logo,'https://cdn.invalid/logo.png');
  publishing.PUBLISH_ARTWORK['codex-public-atom'].iconPage='https://cdn.invalid/publisher.html';
  await p.sql('UPDATE dp_publication SET head=NULL WHERE feed=?',handle);
  clock+=60000;
  assert.equal((await runTick(tick(),publishing,publishedDeps)).publication,'published');
  const {root:withIconPage}=parseAtom(gunzipSync([...published.values()][0]).toString());
  const alternate=withIconPage.link.find(link=>link['@_rel']==='alternate');
  assert.equal(alternate['@_href'],'https://cdn.invalid/publisher.html');
  assert.equal(alternate['@_type'],'text/html');
  assert.equal(withIconPage.icon,undefined);
  assert.equal(withIconPage.logo,undefined);
  assert.equal(withIconPage.entry.id,root.entry.id);
  const archiveEnv={...env,TASK_ROLE:'archive',DAILY_JOB_LIMIT:'1200'};
  for(const pending of await p.sql("SELECT object_key FROM dp_archive WHERE state='ready'")) {
    clock+=60000;
    assert.equal((await runTick(tick(),archiveEnv,deps)).verified,true,pending.object_key);
  }
  const retryBody='Recover an archive that exceeded the original retry limit';
  const retryHash=await hash(retryBody),retryKey='o/'+retryHash;
  await p.put(retryKey,retryBody);
  await p.sql("INSERT INTO dp_archive(object_key,sha256,state,attempts,error) VALUES(?,?,'dead',5,'retry')",retryKey,retryHash);
  await p.sql("INSERT INTO dp_archive(object_key,sha256,state,error) VALUES(?,?,'dead','denied')",'o/'+ 'a'.repeat(64),'a'.repeat(64));
  const outage={...deps,cosFetch:async()=>{throw Error('network outage');}};
  for(const delay of [32,60,60]) {
    clock+=60000;
    const failed=await runTick(tick(),archiveEnv,outage);
    assert.equal(failed.error,'retry');
    const [row]=await p.sql('SELECT state,next_ms FROM dp_archive WHERE object_key=?',retryKey);
    assert.equal(row.state,'ready');
    assert.equal(row.next_ms,clock+delay*60000);
    clock+=60000;
    assert.equal((await runTick(tick(),archiveEnv,outage)).idle,true);
    clock=row.next_ms-60000;
  }
  clock+=60000;
  assert.equal((await runTick(tick(),archiveEnv,deps)).verified,true);
  assert.deepEqual(await p.sql("SELECT state,error FROM dp_archive WHERE error='denied'"),[{state:'dead',error:'denied'}]);
  const anon=await worker.fetch(new Request('https://private.invalid/'));assert.equal(anon.status,404);assert.equal(await anon.text(),'');
  receipt.scheduler={disabled_zero_source_calls:true,missing_control_defaults_paused:true,d1_pause_stops_new_io:true,disabled_feed_skipped:true,duplicate_tick_deduped:true,four_hour_due_time_respected:true,archive_denial_preserves_reader:true,backpressure_stops_fetch:true,rotated_slot_B_signs:true,no_master_key_or_oauth_assumption:true,scope_mismatch_rejected:true,source_failure_keeps_last_success:true,paused_feed_retry_skipped:true,one_nightly_backup_sealed:true,daily_cap_prevents_source_io:true,reader_get_head_304_bad_token_no_store:true,public_admin_surface_404:true};
  if(process.env.SCHEDULER_RECEIPT_PATH)await writeFile(process.env.SCHEDULER_RECEIPT_PATH,JSON.stringify(receipt,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(receipt));
 }finally{await mf.dispose();}
});
test('rendered deployment configs stay off without separate activation approval',async()=>{
 const d={account_id:'a'.repeat(32),database_id:'11111111-1111-4111-8111-111111111111',database_name:'synthetic-state',staging_bucket:'synthetic-stage',worker_prefix:'synthetic-private',cos_appid:'1250000000',cos_bucket:'synthetic-1250000000',cos_prefix:'0123456789abcdef/',verified_dedicated_scope:true,verified_private_bucket:true,verified_versioning_disabled:true};
 const {configs,policy}=await renderConfigs(d);assert.equal(Object.keys(configs).length,3);for(const c of Object.values(configs)){assert.equal(c.workers_dev,false);assert.equal(c.preview_urls,false);assert.deepEqual(c.routes,[]);assert.deepEqual(c.triggers.crons,[]);assert.equal(c.vars.SCHEDULE_ENABLED,'no');assert.equal(c.observability.enabled,false);assert.ok(!JSON.stringify(c).includes('synthetic-key'));}
 assert.deepEqual(policy.statement[0].action,['cos:PutObject','cos:HeadObject','cos:GetObject']);assert.equal(policy.statement[0].resource.length,1);await assert.rejects(renderConfigs(d,{activate:true}),/not-approved/);await assert.rejects(renderConfigs({...d,secretKey:'should-never-be-read'}),/descriptor/);
 const approved=await renderConfigs({...d,activation_approval_ref:'synthetic-offline-only'},{activate:true});for(const c of Object.values(approved.configs))assert.deepEqual(c.triggers.crons,['* * * * *']);
 const bundle=await build({entryPoints:[new URL('./scheduler.mjs',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'browser',external:['node:crypto','node:zlib']});assert.ok(bundle.outputFiles[0].text.includes('scheduled'));
});
test('overlapping scoped key slots rotate without automatic fallback or STS',async()=>{
 const base={COS_APPID:'1250000000',COS_BUCKET:'synthetic-1250000000',COS_PREFIX:'0123456789abcdef/',COS_ACTIVE_SLOT:'A',COS_PERSISTENT_AUTH_APPROVED:'yes',COS_PRIVATE_VERIFIED:'yes',COS_VERSIONING_DISABLED_VERIFIED:'yes'};
 base.COS_SCOPE_SHA256=await hash(JSON.stringify(prefixPolicy({appid:base.COS_APPID,bucket:base.COS_BUCKET,prefix:base.COS_PREFIX})));
 const a={kind:'scoped-cam-key',principalClass:'dedicated-subuser',scopeSha256:base.COS_SCOPE_SHA256,id:'synthetic-A',key:'synthetic-A-key-no-permissions'},b={...a,id:'synthetic-B',key:'synthetic-B-key-no-permissions'};base.ARCHIVE_KEY_A=JSON.stringify(a);base.ARCHIVE_KEY_B=JSON.stringify(b);
 const both=mockCos({credentialsList:[a,b]}),body='Synthetic rotation body',key='o/'+await hash(body),now=()=>2000000000000;
 const first=await archiveClient(base,{fetchImpl:both.fetchImpl,now});assert.equal((await first.deliver(key,body)).verified,true);
 const rotated=await archiveClient({...base,COS_ACTIVE_SLOT:'B'},{fetchImpl:both.fetchImpl,now});assert.equal((await rotated.deliver(key,body)).duplicate,true);assert.equal(both.counts.accepted,1);
 const oldOnly=mockCos({credentialsList:[a]}),newClient=await archiveClient({...base,COS_ACTIVE_SLOT:'B'},{fetchImpl:oldOnly.fetchImpl,now});await assert.rejects(newClient.deliver(key,body),/denied/);assert.equal(oldOnly.counts.accepted,0);assert.ok(oldOnly.capture.every(x=>x.options.headers.authorization.includes('q-ak=synthetic-B')));
});
