import test from 'node:test';import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {Pipeline,hash} from './pipeline.mjs';import {mockCos} from './mock-cos.mjs';
import {beginPagedBackup,pagedBackupStep,beginPagedRestore,pagedRestoreStep} from './paged-backup.mjs';
test('paged sealed history exceeds old limits, resumes both directions and never overwrites active state',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'rss-paged-'));
 const mf=new Miniflare(convertV4MiniflareOptions({name:'paged-history-local',host:'127.0.0.1',modules:true,script:'export default {fetch(){return new Response(null,{status:404})}}',compatibilityDate:'2026-12-05',d1Databases:{SOURCE:'paged-source',TARGET:'paged-target',EXISTING:'existing-state'},r2Buckets:{SOURCE_OBJECTS:'paged-source',TARGET_OBJECTS:'paged-target',EXISTING_OBJECTS:'existing'},d1Persist:join(temp,'d1'),r2Persist:join(temp,'r2'),telemetry:{enabled:false}}));
 const receipt={context:'local-miniflare-plus-mock-COS',remote_resources:false,live_db_opened:false};
 try{
  await mf.ready;const schema=await readFile(new URL('./schema.sql',import.meta.url),'utf8');const sourceDB=await mf.getD1Database('SOURCE'),targetDB=await mf.getD1Database('TARGET'),existingDB=await mf.getD1Database('EXISTING');for(const db of [sourceDB,targetDB,existingDB])await db.exec(schema);
  const sourceR2=await mf.getR2Bucket('SOURCE_OBJECTS'),targetR2=await mf.getR2Bucket('TARGET_OBJECTS');let p=new Pipeline(sourceDB,sourceR2),target=new Pipeline(targetDB,targetR2);const existing=new Pipeline(existingDB,await mf.getR2Bucket('EXISTING_OBJECTS'));
  const handle='b'.repeat(32),token='r'.repeat(43),tokenHash=await hash(token);await p.addFeed(handle,'codex-public-atom',tokenHash);
  const itemCount=2600,objectCount=50,bodyChars=384*1024,keys=[];let originalBytes=0;
  // Shared public/synthetic article bodies are deduplicated across stable IDs.
  for(let i=0;i<objectCount;i++){const body=JSON.stringify({original:'Synthetic-'+i+' '+('x'.repeat(bodyChars)),translation:'模拟译文😀 '+i});const key='o/'+await hash(body);keys.push(key);originalBytes+=Buffer.byteLength(body);await p.put(key,body);}
  for(let offset=0;offset<itemCount;offset+=20){const statements=[];for(let i=offset;i<Math.min(offset+20,itemCount);i++){const key=keys[i%keys.length];statements.push(['INSERT INTO dp_item(feed,wire_id,published) VALUES(?,?,?)',handle,'urn:synthetic:stable:'+i,'2026-12-05T00:00:00Z'],['INSERT INTO dp_revision(feed,wire_id,content_hash,object_key) VALUES(?,?,?,?)',handle,'urn:synthetic:stable:'+i,key.slice(2),key]);}await p.batch(statements);}
  const atom='<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:synthetic</id><updated>2026-12-05T00:00:00Z</updated><entry><id>urn:synthetic:stable:0</id><title>Public original / 模拟译文</title><updated>2026-12-05T00:00:00Z</updated></entry></feed>',atomHash=await hash(atom),snapshot='c'.repeat(64);await p.put('o/'+atomHash,atom);await p.sql('INSERT INTO dp_snapshot(id,feed,body_key,etag,last_modified) VALUES(?,?,?,?,?)',snapshot,handle,'o/'+atomHash,'"'+atomHash+'"','Sat, 05 Dec 2026 00:00:00 GMT');await p.sql('UPDATE dp_feed SET head=?,generation=1 WHERE handle=?',snapshot,handle);
  const sourceStats=[p.stats],targetStats=[target.stats];p.resetStats();
  const m=mockCos(),session='synthetic-paged-history';
  // Canonical COS body remains usable when historical CF staging has expired.
  await m.archive.deliver(keys[0],await p.get(keys[0]));await sourceR2.delete(keys[0]);
  await beginPagedBackup(p,session);const initialCounts=(await p.sql('SELECT count(*) AS n FROM dp_item'))[0].n;
  // After cut: new data/head must not enter the already frozen backup.
  await p.sql('INSERT INTO dp_item VALUES(?,?,?)',handle,'urn:synthetic:after-cut','2026-12-06T00:00:00Z');await p.sql('UPDATE dp_feed SET generation=2,etag=? WHERE handle=?','"after-cut"',handle);
  let steps=0,sealed,restarts=0,ackFailure=false;
  // Lose a server ACK before its D1 checkpoint; retry must reconcile same object.
  await pagedBackupStep(p,m.archive,session);m.setLoseAck(true);try{await pagedBackupStep(p,m.archive,session);}catch(e){assert.equal(e.message,'retry');ackFailure=true;}assert.equal(ackFailure,true);
  for(;;){if(++steps%31===0){p=new Pipeline(sourceDB,sourceR2);sourceStats.push(p.stats);restarts++;await beginPagedBackup(p,session);}const r=await pagedBackupStep(p,m.archive,session);if(r.done){sealed=r;break;}assert.ok(steps<3000);}
  const root=JSON.parse((await m.archive.verify(sealed.manifestKey)).text);assert.equal(root.counts.dp_item,initialCounts);assert.equal(root.objects,objectCount+1);assert.ok(root.pages>200);assert.equal((await p.sql('SELECT generation FROM dp_feed WHERE handle=?',handle))[0].generation,2);
  // Whole-history guardrail: old APIs would exceed both16MiB and5000 statements.
  assert.ok(originalBytes>16*1024*1024);assert.ok(itemCount*2+objectCount+2>5000);
  const restoredId=await beginPagedRestore(target,m.archive,sealed.manifestKey,{[handle]:tokenHash});const read=()=>target.read(new Request('https://local.invalid/'+handle+'/'+token));
  m.setCorrupt(true);await assert.rejects(pagedRestoreStep(target,m.archive,restoredId,{[handle]:tokenHash}),/integrity/);assert.equal((await target.sql('SELECT count(*) AS n FROM dp_feed'))[0].n,0);m.setCorrupt(false);
  let restoreSteps=0,restoreRestarts=0,observedQuarantine=false,restoreCommitAckLost=false,copyAckLost=false;
  function instrumentRestore(){const batch=target.batch.bind(target),put=target.put.bind(target);target.batch=async statements=>{const r=await batch(statements);if(!restoreCommitAckLost&&statements.some(([q])=>q.startsWith('INSERT INTO dp_item'))){restoreCommitAckLost=true;throw Error('synthetic-import-commit-ack-loss');}return r;};target.put=async(...args)=>{await put(...args);if(!copyAckLost){copyAckLost=true;throw Error('synthetic-staging-ack-loss');}};}
  function reopen(){target=new Pipeline(targetDB,targetR2);targetStats.push(target.stats);restoreRestarts++;instrumentRestore();}
  instrumentRestore();
  for(;;){if(++restoreSteps%37===0){reopen();assert.equal(await beginPagedRestore(target,m.archive,sealed.manifestKey,{[handle]:tokenHash}),restoredId);}let r;try{r=await pagedRestoreStep(target,m.archive,restoredId,{[handle]:tokenHash});}catch(e){if(!['synthetic-import-commit-ack-loss','synthetic-staging-ack-loss'].includes(e.message))throw e;reopen();assert.equal((await read()).status,404);continue;}if(r.done)break;if(r.phase==='apply-page'&&!observedQuarantine){assert.equal((await read()).status,404);observedQuarantine=true;}assert.ok(restoreSteps<4000);}
  assert.equal(await (await read()).text(),atom);assert.equal((await target.sql('SELECT count(*) AS n FROM dp_item'))[0].n,itemCount);assert.equal((await target.sql('SELECT count(*) AS n FROM dp_revision'))[0].n,itemCount);assert.equal((await target.sql('SELECT generation FROM dp_feed WHERE handle=?',handle))[0].generation,1);assert.equal((await target.sql('SELECT 1 FROM dp_item WHERE wire_id=?','urn:synthetic:after-cut')).length,0);
  // Full restored-object readback, including UTF8 bilingual payloads.
  for(const key of [...keys,'o/'+atomHash])assert.equal('o/'+await hash(await target.get(key)),key);
  await existing.addFeed('e'.repeat(32),'anthropic-news',await hash('z'.repeat(43)));const existingBefore=JSON.stringify(await existing.sql('SELECT * FROM dp_feed'));await assert.rejects(beginPagedRestore(existing,m.archive,sealed.manifestKey,{[handle]:tokenHash}),/restore-target-not-empty/);assert.equal(JSON.stringify(await existing.sql('SELECT * FROM dp_feed')),existingBefore);
  await assert.rejects(beginPagedRestore(target,m.archive,sealed.manifestKey,{[handle]:await hash('different')}),/restore-config-changed/);
  receipt.history={items:itemCount,revisions:itemCount,distinct_objects:objectCount+1,original_bytes:originalBytes,metadata_pages:root.pages,old16MiB_and5000_statement_limits_exceeded:true};
  receipt.recovery={backup_steps:steps,backup_reopens:restarts,restore_steps:restoreSteps,restore_reopens:restoreRestarts,lost_ack_reconciled:ackFailure,import_commit_ack_loss_resumed:restoreCommitAckLost,staging_object_ack_loss_resumed:copyAckLost,cos_canonical_body_recovers_missing_CF_staging:true,frozen_cut_excludes_new_items:true,frozen_head_generation_restored:true,reader_404_until_atomic_activation:observedQuarantine,all_object_sha256_readback:true,bilingual_utf8_intact:true,corrupt_page_zero_feed_writes:true,existing_state_unchanged:true,new_auth_config_bound:true};
  const sum=values=>Object.fromEntries(Object.keys(values[0]).map(k=>[k,values.reduce((n,v)=>n+v[k],0)]));
  receipt.cost={cos_calls:m.archive.calls,accepted_objects:m.counts.accepted,backup_and_restore_sql:{source:sum(sourceStats),target:sum(targetStats)},note:'Local binding counts across all reopened clients; includes fault probes and post-cut test writes, excludes initial seed/setup. Not billing or cloud CPU.'};
  if(process.env.PAGED_RECEIPT_PATH)await writeFile(process.env.PAGED_RECEIPT_PATH,JSON.stringify(receipt,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(receipt));
 }finally{await mf.dispose();await rm(temp,{recursive:true,force:true});}
});
