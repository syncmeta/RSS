import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {build} from 'esbuild';
import worker, {approvedSources, scheduledTask} from './orchestrator.mjs';
import {Pipeline,hash} from './pipeline.mjs';
import {prefixPolicy} from './credentials.mjs';
import {mockCos} from './mock-cos.mjs';

test('LatePost normalizes relative dates across the Beijing year boundary', async () => {
  const {outputFiles} = await build({
    stdin: {
      resolveDir: new URL('.',import.meta.url).pathname,
      contents: `import { normalizePublisherFeed } from './publisher-feed.mjs';
        export default { async fetch() {
          Date.now = () => Date.UTC(2026,11,31,16,15);
          const rows = ['今天 00:12','昨天 23:58','12月31日 23:30'];
          const listing = Response.json({data:rows.map((_,i) => ({id:i+1,detail_url:'/news/'+(i+1),title:'Article '+i}))});
          return normalizePublisherFeed(listing,{format:'latepost',title:'晚点'},async url => {
            const date = rows[Number(new URL(url).pathname.split('/').at(-1))-1];
            return new Response('<time class="article-header-date">'+date+'</time><div id="select-main"><p>正文</p></div>',
              {headers:{'content-type':'text/html; charset=utf-8'}});
          });
        }};`,
    },
    bundle:true, format:'esm', platform:'node', write:false,
  });
  const worker = new Miniflare(convertV4MiniflareOptions({name:'latepost-local',host:'127.0.0.1',
    modules:true,script:outputFiles[0].text,compatibilityDate:'2026-12-05',telemetry:{enabled:false}}));
  try {
    const response = await worker.dispatchFetch('http://localhost/');
    assert.equal(response.status,200);
    const dates = [...(await response.text()).matchAll(/<published>([^<]+)<\/published>/g)].map(match => match[1]);
    assert.deepEqual(dates,['2026-12-31T16:12:00.000Z','2026-12-31T15:58:00.000Z','2026-12-31T15:30:00.000Z']);
  } finally {
    await worker.dispose();
  }
});

test('private RSSHub binding, durable translation claim, idempotent receipt and COS archive', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({name:'orchestrator-local',host:'127.0.0.1',modules:true,script:'export default {fetch(){return new Response(null,{status:404})}}',compatibilityDate:'2026-12-05',d1Databases:{STATE:'orchestrator-db'},r2Buckets:{ATOMS:'orchestrator-objects'},telemetry:{enabled:false}}));
  try {
    const STATE=await mf.getD1Database('STATE'), ATOMS=await mf.getR2Bucket('ATOMS');
    await STATE.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:source</id><updated>2026-12-05T00:00:00Z</updated><entry><id>urn:example:item</id><title>Original</title><updated>2026-12-05T00:00:00Z</updated><content>Original body</content></entry></feed>';
    let hits=0;
    const RSSHUB={async fetch(req){hits++;assert.equal(new URL(req.url).pathname,'/anthropic/news');assert.equal(new URL(req.url).search,'?format=atom');return new Response(atom);}};
    const token='m'.repeat(43), handle='a'.repeat(32), registry={'hub-news':'/anthropic/news'};
    const env={STATE,ATOMS,RSSHUB,RSSHUB_ROUTES:registry,SCHEDULE_ENABLED:'yes',TRANSLATION_ENABLED:'yes',EXECUTOR_HOST:'executor.invalid',EXECUTOR_TOKEN_SHA256:await hash(token)};
    const p=new Pipeline(STATE,ATOMS,{additionalSources:approvedSources(registry)});
    await p.addFeed(handle,'hub-news',await hash('x'.repeat(43)));
    await p.sql('UPDATE dp_feed SET enabled=1 WHERE handle=?',handle);
    for(const role of ['fetch','archive'])await p.sql('INSERT INTO dp_control VALUES(?,0)',role);
    const clock=2000000000000;
    assert.equal((await scheduledTask({cron:'*/2 * * * *',scheduledTime:clock},env,{now:()=>clock})).entries,1);
    assert.equal(hits,1);
    assert.throws(()=>approvedSources({'hub-invalid':'/path/../private'}),/unapproved/);
    assert.throws(()=>approvedSources({'hub-invalid':'/path?key=synthetic'}),/unapproved/);
    const command=(body,access=token)=>worker.fetch(new Request('https://executor.invalid/v1/work',{method:'POST',headers:{Authorization:'Bearer '+access},body:JSON.stringify(body)}),env);
    assert.equal((await command({op:'claim'},'q'.repeat(43))).status,404);
    const [first,second]=await Promise.all([command({op:'claim'}),command({op:'claim'})]);
    const results=await Promise.all([first.json(),second.json()]);assert.equal(results.filter(Boolean).length,1);
    const job=results.find(Boolean);
    assert.equal(job.source.id,'urn:example:item');
    const body={op:'finish',contentHash:job.contentHash,lease:job.lease,title:'译文标题',text:'模拟译文'};
    assert.equal((await (await command(body)).json()).accepted,true);
    assert.equal((await (await command(body)).json()).accepted,true);
    assert.equal((await (await command({...body,text:'不同结果'})).json()).accepted,false);
    const props={appid:'1250000000',bucket:'synthetic-1250000000',prefix:'0123456789abcdef/'};
    const scope=await hash(JSON.stringify(prefixPolicy(props)));
    const key={kind:'scoped-cam-key',principalClass:'dedicated-subuser',scopeSha256:scope,id:'synthetic-archive',key:'synthetic-local-only'};
    const cos=mockCos({credentialsList:[key]});
    Object.assign(env,{COS_APPID:props.appid,COS_BUCKET:props.bucket,COS_PREFIX:props.prefix,COS_SCOPE_SHA256:scope,COS_PERSISTENT_AUTH_APPROVED:'yes',COS_PRIVATE_VERIFIED:'yes',COS_VERSIONING_DISABLED_VERIFIED:'yes',COS_ACTIVE_SLOT:'A',ARCHIVE_KEY_A:JSON.stringify(key)});
    for(let i=0;i<3;i++) assert.equal((await scheduledTask({cron:'* * * * *',scheduledTime:clock+i*60000},env,{now:()=>clock+i*60000,cosFetch:cos.fetchImpl})).verified,true);
    assert.equal(cos.counts.accepted,3);
    const [translated]=await p.sql("SELECT output_key FROM dp_translation WHERE state='done'");
    const verified=await cos.archive.verify(translated.output_key);
    assert.equal(JSON.parse(verified.text).text,'模拟译文');
    const reader=new Request('https://local.invalid/'+handle+'/'+'x'.repeat(43));
    assert.equal(await (await p.read(reader)).text(),atom);
    assert.equal((await (await command({op:'claim'})).json()),null);
  } finally {await mf.dispose();}
});
