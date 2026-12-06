import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {Pipeline,hash} from './pipeline.mjs';
import {ArchiveOutbox} from './cos-archive.mjs';import {mockCos} from './mock-cos.mjs';import {build} from 'esbuild';
const schema=await readFile(new URL('./schema.sql',import.meta.url),'utf8');
const temp=await mkdtemp(join(tmpdir(),'rss-durable-preview-'));
const mf=new Miniflare(convertV4MiniflareOptions({name:'isolated-durable-preview',host:'127.0.0.1',modules:true,script:'export default {fetch(){return new Response(null,{status:404,headers:{"cache-control":"no-store"}})}}',compatibilityDate:'2026-12-05',d1Databases:{DB:'local-primary',RESTORE:'local-restore',LOAD:'local-load'},r2Buckets:{BUCKET:'local-primary',RESTORE_BUCKET:'local-restore',LOAD_BUCKET:'local-load'},d1Persist:join(temp,'d1'),r2Persist:join(temp,'r2'),telemetry:{enabled:false}}));
const result={context:'local-miniflare-not-cloud-platform',remote_resources:false,production_bindings:false};
try{
 await mf.ready;const db=await mf.getD1Database('DB'),r2=await mf.getR2Bucket('BUCKET');await db.exec(schema);
 const token='t'.repeat(43),handle='0'.repeat(32),tokenHash=await hash(token);let clock=1000000,mode='200',sawConditional=false;
 const fallback='<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><id>urn:public-test</id><title>Public sample</title><updated>2026-12-05T00:00:00Z</updated><entry><id>urn:synthetic:1</id><title>Sample</title><updated>2026-12-05T00:00:00Z</updated></entry></feed>';
 const publicPath=process.argv[2];const publicBody=publicPath?await readFile(publicPath,'utf8'):fallback;
 const fetchSource=async(_url,options)=>{sawConditional=!!options.headers['if-none-match'];if(mode==='timeout')throw new DOMException('synthetic','TimeoutError');if(mode==='invalid')return new Response('<broken/>');if(mode==='304')return new Response(null,{status:options.headers['if-none-match']?304:200,headers:{etag:'"source"'}});if(mode!=='200')return new Response(null,{status:Number(mode)});return new Response(publicBody,{headers:{etag:'"source"','last-modified':'Sat, 05 Dec 2026 00:00:00 GMT'}});};
 const p=new Pipeline(db,r2,{now:()=>clock,fetchSource});await p.addFeed(handle,'codex-public-atom',tokenHash);await p.schedule(handle);const first=await p.runOne();assert.ok(first.entries>0);
 const url='https://local.invalid/'+handle+'/'+token,read=()=>p.read(new Request(url));const initial=await read(),body=await initial.text(),etag=initial.headers.get('etag');assert.equal(body,publicBody);assert.equal(initial.headers.get('cache-control'),'no-store');
 result.public_sample={provided:!!publicPath,entries:first.entries,body_readback_equal:body===publicBody};
 const anon=await p.read(new Request('https://local.invalid/'+handle+'/'+'x'.repeat(43)));assert.equal(anon.status,404);assert.equal(await anon.text(),'');
 for(const headers of [{'if-none-match':etag},{'if-none-match':'W/'+etag},{'if-modified-since':initial.headers.get('last-modified')}]){const r=await p.read(new Request(url,{headers}));assert.equal(r.status,304);assert.equal(await r.text(),'');}
 mode='304';await p.schedule(handle);assert.equal((await p.runOne()).unchanged,true);assert.equal(sawConditional,true);const unchanged=(await p.sql('SELECT count(*) AS n FROM dp_revision'))[0].n;
 mode='200';await p.schedule(handle);await p.runOne();assert.equal((await p.sql('SELECT count(*) AS n FROM dp_revision'))[0].n,unchanged);
 const restarted=new Pipeline(db,r2,{fetchSource,now:()=>clock});assert.equal(await (await restarted.read(new Request(url))).text(),body);
 for(const [status,expected] of [['500','network'],['timeout','timeout'],['invalid','parse'],['401','denied'],['403','denied'],['429','rate-limit']]){
  await p.sql("UPDATE dp_job SET state='done' WHERE feed=?",handle);mode=status;await p.schedule(handle);assert.equal((await p.runOne()).failed,expected);assert.equal(await (await read()).text(),body);
 }
 // Explicitly rerun a dead parse job after repair. Retryable failures respect backoff.
 await p.sql("UPDATE dp_job SET state='dead' WHERE feed=?",handle);mode='200';await p.retryDead(handle);assert.ok((await p.runOne()).entries);
 await p.schedule(handle);mode='500';await p.runOne();assert.equal((await p.runOne()).ran,false);clock+=60001;mode='200';assert.ok((await p.runOne()).entries);
 await p.schedule(handle);const claimed=await p.claim();assert.ok(claimed);assert.equal(await p.claim(),null);clock+=60001;const newer=await p.claim();assert.ok(newer&&newer.owner!==claimed.owner);await p.settle(claimed);assert.equal((await p.sql('SELECT owner FROM dp_job WHERE feed=?',handle))[0].owner,newer.owner);await p.settle(newer);
 // Missing published object fails closed; unconditional next200 can repair it.
 const head=(await p.sql('SELECT body_key FROM dp_snapshot WHERE id=(SELECT head FROM dp_feed WHERE handle=?)',handle))[0].body_key;
 await r2.delete(head);assert.equal((await read()).status,404);await p.schedule(handle);mode='200';await p.runOne();assert.equal(await (await read()).text(),body);
 result.contract={anonymous_404:true,source_conditional_304:true,revision_dedupe:true,restart_persistence:true,network_timeout_parse_auth_rate_failure_retains_history:true,retry_backoff:true,explicit_dead_rerun:true,exclusive_lease_and_stale_completion:true,missing_object_fail_closed_and_repair:true,reader_conditional_refresh:true};
 const backup=await p.backup();assert.ok(!backup.bundle.includes(tokenHash));const restoredDB=await mf.getD1Database('RESTORE'),restoredR2=await mf.getR2Bucket('RESTORE_BUCKET');await restoredDB.exec(schema);const restored=new Pipeline(restoredDB,restoredR2);
 const before={...restored.stats};await assert.rejects(restored.restore(backup.bundle+'x',backup.sha256,{[handle]:tokenHash}),/backup-corrupt/);assert.equal(restored.stats.r2_a,before.r2_a);
 const restoredCounts=await restored.restore(backup.bundle,backup.sha256,{[handle]:tokenHash});assert.equal(await (await restored.read(new Request(url))).text(),body);await assert.rejects(restored.restore(backup.bundle,backup.sha256,{[handle]:tokenHash}),/restore-target-not-empty/);
 result.backup={...restoredCounts,readback_equal:true,bad_digest_zero_object_writes:true,existing_target_refused:true,reader_secrets_excluded:true};
 await p.sql('UPDATE dp_archive SET next_ms=? WHERE object_key<>(SELECT MIN(object_key) FROM dp_archive)',clock+3600000);
 const cos=mockCos(),outbox=new ArchiveOutbox(p,cos.archive);cos.setLoseAck(true);const archiveFail=await outbox.drainOne();assert.equal(archiveFail.error,'retry');assert.equal(await (await read()).text(),body);clock+=60001;assert.equal((await outbox.drainOne()).verified,true);assert.equal(cos.counts.accepted,1);
 // Duplicate outbox delivery reconciles by HEAD+verified GET, never a second PUT.
 await p.sql("UPDATE dp_archive SET state='ready',next_ms=0 WHERE state='done'");assert.equal((await outbox.drainOne()).verified,true);assert.equal(cos.counts.accepted,1);const firstArchiveKey=(await p.sql("SELECT object_key FROM dp_archive WHERE state='done' LIMIT 1"))[0].object_key;assert.ok((await cos.archive.verify(firstArchiveKey)).text);
 result.cos_outbox={offline_only:true,timeout_after_cos_commit_reconciled:true,duplicate_no_second_accepted_put:true,reader_unchanged_during_archive_failure:true,signed_readback_integrity:true,production_cos_requests:0};
 // Run the same code inside actual local workerd, including HTMLRewriter adapter.
 const built=await build({entryPoints:[new URL('./harness.mjs',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'browser',loader:{'.sql':'text'}});
 const localWorker=new Miniflare(convertV4MiniflareOptions({name:'durable-worker-harness',host:'127.0.0.1',modules:true,script:built.outputFiles[0].text,compatibilityDate:'2026-12-05',d1Databases:{DB:'worker-only'},r2Buckets:{BUCKET:'worker-only'},bindings:{LOCAL_TEST:'true'},telemetry:{enabled:false},serviceBindings:{PUBLIC_SOURCE:async request=>new Response(new URL(request.url).hostname==='github.com'?publicBody:'<div data-listing-row><a class="Card_title-link" href="/news/synthetic-public-example">Public example</a><time>December 5, 2026</time></div>',{headers:{etag:'"public-source"'}})}}));
 try{const control={handle,source:'codex-public-atom',tokenHash};const init=await localWorker.dispatchFetch('http://local.invalid/init',{method:'POST',body:JSON.stringify(control)});assert.ok((await init.json()).entries>0);const fromWorker=await localWorker.dispatchFetch(url);assert.equal(fromWorker.status,200);assert.equal(await fromWorker.text(),body);
 const htmlAdapter=await localWorker.dispatchFetch('http://local.invalid/add',{method:'POST',body:JSON.stringify({handle:'f'.repeat(32),source:'anthropic-news',tokenHash})});assert.equal((await htmlAdapter.json()).entries,1);const htmlRead=await localWorker.dispatchFetch('https://local.invalid/'+'f'.repeat(32)+'/'+token);assert.equal(htmlRead.status,200);assert.ok((await htmlRead.text()).includes('<id>https://www.anthropic.com/news/synthetic-public-example</id>'));
 result.workerd={bundled:true,public_atom_persist_and_authenticated_read:true,anthropic_synthetic_html_adapter_and_stable_id:true};
 }finally{await localWorker.dispose();}
 //71 distinct synthetic source bodies,10 entries each. Not a claim of real OPML mapping.
 const loadDB=await mf.getD1Database('LOAD'),loadR2=await mf.getR2Bucket('LOAD_BUCKET');await loadDB.exec(schema);let phase='bootstrap',counter=0;
 function fixture(index,newIDs=false){return '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><id>urn:feed:'+index+'</id><title>Sample</title><updated>2026-12-05T00:00:00Z</updated>'+Array.from({length:10},(_,i)=>'<entry><id>urn:fixture:'+index+':'+(newIDs?'next':'initial')+':'+i+'</id><title>Public fixture</title><updated>2026-12-05T00:00:00Z</updated><summary>Measured sample</summary></entry>').join('')+'</feed>';}
 const load=new Pipeline(loadDB,loadR2,{now:()=>clock,fetchSource:async(_url,o)=>{const n=counter++%71;if(phase==='304'){assert.ok(o.headers['if-none-match']);return new Response(null,{status:304});}return new Response(fixture(n,phase==='new10'),{headers:{etag:'"v'+phase+'"'}});}});
 const handles=Array.from({length:71},(_,i)=>i.toString(16).padStart(32,'0'));
 for(const h of handles)await load.addFeed(h,'codex-public-atom',tokenHash);
 const measured={};for(const v of ['bootstrap','304','same200','new10']){phase=v;counter=0;load.resetStats();for(const h of handles){await load.schedule(h);const r=await load.runOne();assert.ok(!r.failed);}measured[v]={...load.stats};}
 load.resetStats();const sampleUrl='https://local.invalid/'+handles[0]+'/'+token;await load.read(new Request(sampleUrl));measured.reader200={...load.stats};
 const sample=await load.read(new Request(sampleUrl));load.resetStats();await load.read(new Request(sampleUrl,{headers:{'if-none-match':sample.headers.get('etag')}}));measured.reader304={...load.stats};
 load.resetStats();const loadBackup=await load.backup();measured.backup={...load.stats,bytes:Buffer.byteLength(loadBackup.bundle),objects:loadBackup.objects};
 const budgetCos=mockCos();const budgetOutbox=new ArchiveOutbox(load,budgetCos.archive);load.resetStats();assert.equal((await budgetOutbox.drainOne()).verified,true);measured.cos_delivery_one={...load.stats,cos_calls:{...budgetCos.archive.calls}};
 const multiply=(s,n)=>Object.fromEntries(Object.entries(s).filter(([k])=>['rows_read','rows_written','r2_a','r2_b','source_requests'].includes(k)).map(([k,v])=>[k,v*n]));
 result.capacity={kind:'measured-local-binding-rows-and-instrumented-R2-calls-includes-COS-outbox-enqueue',sources:71,entries_per_source:10,measured_per_round:measured,hourly_daily_304:multiply(measured['304'],24),hourly_daily_10_new_each_fetch:multiply(measured.new10,24),two_hour_daily_10_new_each_fetch:multiply(measured.new10,12),quarter_hour_daily_10_new_each_fetch:multiply(measured.new10,96),reader1000_daily_all200:multiply(measured.reader200,1000),backup_limit_bytes:16*1024*1024,restore_max_statements:5000,actual71_mapping:false};
 const withArchive={...measured.new10};for(const key of ['rows_read','rows_written','r2_a','r2_b'])withArchive[key]+=measured.cos_delivery_one[key]*measured.new10.r2_a;
 result.capacity.complete_with_archive_two_hour_daily=multiply(withArchive,12);result.capacity.complete_with_archive_four_hour_daily=multiply(withArchive,6);result.capacity.default_interval_hours=4;
 const output=process.env.RECEIPT_PATH;if(output)await writeFile(output,JSON.stringify(result,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(result));
}finally{await mf.dispose();await rm(temp,{recursive:true,force:true});}
