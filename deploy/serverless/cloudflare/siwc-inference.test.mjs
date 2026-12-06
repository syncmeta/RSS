import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {build} from 'esbuild';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {scheduledTask, approvedSources} from './orchestrator.mjs';
import {Pipeline, hash} from './pipeline.mjs';
import {prefixPolicy} from './credentials.mjs';
import {mockCos} from './mock-cos.mjs';

function events(values, chunkSize = 11) {
  const bytes = new TextEncoder().encode(values.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join(''));
  const body = new ReadableStream({start(controller) {
    for (let at=0;at<bytes.length;at+=chunkSize) controller.enqueue(bytes.slice(at,at+chunkSize));
    controller.close();
  }});
  return new Response(body, {headers:{'content-type':'text/event-stream; charset=utf-8'}});
}

test('private Workerd RPC sends a direct SIWC stream, archives once and keeps originals on failure', async () => {
  const model = 'gpt-6.2-sol';
  const testAccess = 'mock.credential.only';
  const clientId = 'oaiapp_synthetic_runner';
  const registry = {'hub-news':'/anthropic/news'};
  const bundle = await build({entryPoints:[new URL('./alarm-worker.mjs',import.meta.url).pathname],bundle:true,
    write:false,format:'esm',platform:'browser',external:['cloudflare:workers','node:*']});
  const calls = [];
  const partCalls = [];
  let upstream = 'deny';
  const mf = new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',telemetry:{enabled:false},workers:[{
    name:'test-only-caller', modules:true, compatibilityDate:'2026-12-05',
    serviceBindings:{SIWC:{name:'candidate',entrypoint:'SiwcTranslationControl'}},
    script:`export default {async fetch(req, env) {
      const {accessToken, expiresAt, install, scheduled} = await req.json();
      if (install) return Response.json(await env.SIWC.installGrant(install));
      if (scheduled) return Response.json(await env.SIWC.translateNext());
      return Response.json(await env.SIWC.translateOne(accessToken,expiresAt));
    }}`,
  },{
    name:'candidate',modules:true,compatibilityDate:'2026-12-05',compatibilityFlags:['nodejs_compat'],
    script:bundle.outputFiles[0].text,
    bindings:{TRANSLATION_ENABLED:'yes',SIWC_ENABLED:'yes',SIWC_MODEL:model,SIWC_CLIENT_ID:clientId,SIWC_STATE_KEY:'ab'.repeat(32)},
    d1Databases:{STATE:'siwc-test-state'},r2Buckets:{ATOMS:'siwc-test-objects'},
    durableObjects:{SCHEDULE_ALARM:{className:'PersonalRssAlarm',useSQLite:true},SIWC_SESSION:{className:'SiwcSession',useSQLite:true}},
    outboundService:async request => {
      calls.push(upstream);
      assert.equal(request.url,'https://api.openai.com/v1/responses');
      assert.equal(request.method,'POST');
      assert.equal(request.headers.get('authorization'),'Bearer '+testAccess);
      const body = await request.json();
      assert.equal(body.model,model);
      assert.equal(body.store,false);
      assert.equal(body.stream,true);
      assert.deepEqual(Object.keys(body).sort(),['input','instructions','model','store','stream','text']);
      assert.equal(body.text.format.type,'json_schema');
      const original = JSON.parse(body.input[0].content);
      if (upstream==='deny') return new Response(null,{status:403});
      if (upstream==='limit') return new Response(null,{status:429});
      if (upstream==='html') {
        assert.equal(original.title,'HTML heading');
        assert.doesNotMatch(original.text,/https:|script|<h2>|literal/);
        const output=JSON.stringify({title:'文章標題',text:original.text.replace('Heading','小標題')
          .replace('Clickable','連結').replace('List item','清單').replace('Plain text','&<model/>' )});
        return events([{type:'response.output_text.delta',delta:output},
          {type:'response.completed',response:{status:'completed'}}]);
      }
      if (upstream==='checkpoint-retry') {
        const part=original.text[0];
        partCalls.push(part);
        if (part==='B' && partCalls.filter(value=>value==='B').length===1) {
          return events([{type:'response.incomplete'}]);
        }
        return events([{type:'response.output_text.delta',delta:JSON.stringify({title:'長文',text:'譯文 '+part})},
          {type:'response.completed',response:{status:'completed'}}]);
      }
      if (upstream==='html-fragments') {
        assert.equal(body.text.format.name,'rss_translation_fragments');
        assert.deepEqual(original.text,['Heading','Plain text','Clickable','List item']);
        return events([{type:'response.output_text.delta',delta:JSON.stringify({title:'重譯標題',
          text:['小標題','內文','超連結','清單']})},{type:'response.completed',response:{status:'completed'}}]);
      }
      const output = JSON.stringify({title:'译文标题 [[RSS_KEEP_0]]',text:upstream==='success'?'译文 [[RSS_KEEP_1]] 和 [[RSS_KEEP_2]]':'部分译文'});
      if (upstream==='success') {
        assert.equal(original.title,'First original [[RSS_KEEP_0]]');
        assert.equal(original.text,'Original link [[RSS_KEEP_1]] and [[RSS_KEEP_2]]');
      }
      const metadata = upstream==='success' ?
        Array.from({length:550},()=>({type:'response.output_text.delta',delta:'',metadata:'x'.repeat(1000)})) : [];
      return events([
        ...metadata,
        {type:'response.output_text.delta',delta:output.slice(0,17)},
        {type:'response.output_text.delta',delta:output.slice(17)},
        ...(upstream==='success'?[{type:'response.completed',response:{status:'completed'}}]:[]),
      ],upstream==='success'?4096:11);
    },
  }]}));
  try {
    const STATE=await mf.getD1Database('STATE','candidate'), ATOMS=await mf.getR2Bucket('ATOMS','candidate');
    await STATE.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    const date='2026-12-05T00:00:00Z';
    const originalTitle='First original `title()`';
    const originalText='Original link https://example.com/public and `code()`';
    const atom=`<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:source</id><updated>${date}</updated>`+
      `<entry><id>urn:item:1</id><title>${originalTitle}</title><updated>${date}</updated><content type="text">${originalText}</content></entry>`+
      `<entry><id>urn:item:2</id><title>Second original</title><updated>${date}</updated><content>Other text</content></entry></feed>`;
    const env={STATE,ATOMS,RSSHUB:{fetch:async()=>new Response(atom)},RSSHUB_ROUTES:registry,SCHEDULE_ENABLED:'yes',TRANSLATION_ENABLED:'yes'};
    const pipeline = new Pipeline(STATE,ATOMS,{additionalSources:approvedSources(registry)});
    const handle='a'.repeat(32), readerToken='x'.repeat(43);
    await pipeline.addFeed(handle,'hub-news',await hash(readerToken));
    await pipeline.sql('UPDATE dp_feed SET enabled=1');
    for(const role of ['fetch','archive']) await pipeline.sql('INSERT INTO dp_control VALUES(?,0)',role);
    const now=Date.now();
    assert.equal((await scheduledTask({cron:'*/2 * * * *',scheduledTime:now},env)).entries,2);
    const rpc=async command=>{
      const response=await mf.dispatchFetch('http://test.invalid/',{method:'POST',body:JSON.stringify(command)});
      assert.equal(response.status,200);
      return response.json();
    };
    const run=(expiresAt=Date.now()+120000)=>rpc({accessToken:testAccess,expiresAt});
    const states=async()=> (await pipeline.sql('SELECT state FROM dp_translation ORDER BY rowid')).map(row=>row.state);
    const httpWorker=await mf.getWorker('candidate');
    assert.equal((await httpWorker.fetch('https://candidate.invalid/v1/work',{method:'POST'})).status,404);
    assert.deepEqual(await run(Date.now()-1),{status:'authorization-required'});
    assert.deepEqual(calls,[]);
    const denied = await run();
    assert.deepEqual(calls,['deny']);
    assert.deepEqual(denied,{status:'authorization-required'});
    assert.deepEqual(await states(),['ready','ready']);
    upstream='limit';
    assert.deepEqual(await run(),{status:'usage-limited'});
    assert.deepEqual(await states(),['ready','ready']);
    assert.deepEqual(await rpc({scheduled:true}),{status:'paused'});
    await pipeline.sql("INSERT INTO dp_control(role,paused) VALUES('translation',0)");
    assert.deepEqual(await rpc({scheduled:true}),{status:'authorization-required'});
    assert.deepEqual(await rpc({install:{clientId,accessToken:testAccess,refreshToken:'synthetic-refresh-no-permissions',
      expiresAt:Date.now()+120000,scope:'offline_access resource.invoke chatgpt.tokens.use.direct'}}),{status:'installed'});
    upstream='success';
    assert.deepEqual(await rpc({scheduled:true}),{status:'archive-queued'});
    assert.deepEqual(await states(),['done','ready']);
    upstream='incomplete';
    assert.deepEqual(await run(),{status:'held-for-review'});
    assert.deepEqual(await states(),['done','uncertain']);
    assert.deepEqual(await run(),{status:'idle'});
    assert.deepEqual(calls,['deny','limit','success','incomplete']);

    const props={appid:'1250000000',bucket:'synthetic-1250000000',prefix:'0123456789abcdef/'};
    const scope=await hash(JSON.stringify(prefixPolicy(props)));
    const key={kind:'scoped-cam-key',principalClass:'dedicated-subuser',scopeSha256:scope,id:'synthetic-archive',key:'synthetic-local-only'};
    const cos=mockCos({credentialsList:[key]});
    cos.setClock(now);
    Object.assign(env,{COS_APPID:props.appid,COS_BUCKET:props.bucket,COS_PREFIX:props.prefix,COS_SCOPE_SHA256:scope,COS_PERSISTENT_AUTH_APPROVED:'yes',COS_PRIVATE_VERIFIED:'yes',COS_VERSIONING_DISABLED_VERIFIED:'yes',COS_ACTIVE_SLOT:'A',ARCHIVE_KEY_A:JSON.stringify(key)});
    for(let i=0;i<4;i++) assert.equal((await scheduledTask({cron:'* * * * *',scheduledTime:now+i*60000},env,{now:()=>now+i*60000,cosFetch:cos.fetchImpl})).verified,true);
    const [translated]=await pipeline.sql("SELECT output_key FROM dp_translation WHERE state='done'");
    const saved=JSON.parse((await cos.archive.verify(translated.output_key)).text);
    assert.equal(saved.title,'译文标题 `title()`');
    assert.equal(saved.text,'译文 https://example.com/public 和 `code()`');
    assert.equal(await (await pipeline.read(new Request('https://local.invalid/'+handle+'/'+readerToken))).text(),atom);
    assert.equal(cos.counts.accepted,4);

    const originalHtml='<h2>Heading</h2><p>Plain text <a href="/article?token=secret">Clickable</a></p>'+
      '<ul><li>List item</li></ul><img src="/figure.webp" alt="figure" onerror="script()">'+
      '<script>script()</script><pre><code>literal &lt;x&gt;</code></pre>';
    const htmlSource=JSON.stringify({id:'https://example.com/base',title:'HTML heading',content:{'@_type':'html','#text':originalHtml}});
    const htmlHash=await hash(htmlSource);
    await pipeline.put('o/'+htmlHash,htmlSource);
    await pipeline.sql("INSERT INTO dp_translation(content_hash,source_key,state) VALUES(?,?,'ready')",htmlHash,'o/'+htmlHash);
    upstream='html';
    assert.deepEqual(await run(),{status:'archive-queued'});
    const [htmlOutput]=await pipeline.sql('SELECT output_key FROM dp_translation WHERE content_hash=?',htmlHash);
    const html=JSON.parse(await pipeline.get(htmlOutput.output_key));
    assert.equal(html.format,'html');
    assert.equal(html.text,'<h2>小標題</h2><p>&amp;&lt;model/&gt; <a href="https://example.com/article">連結</a></p>'+
      '<ul><li>清單</li></ul><img src="https://example.com/figure.webp" alt="figure"><pre><code>literal &lt;x&gt;</code></pre>');

    await pipeline.sql("UPDATE dp_translation SET state='ready',review_reason='invalid-model-output' WHERE content_hash=?",htmlHash);
    upstream='html-fragments';
    assert.deepEqual(await run(),{status:'archive-queued'});
    const [repairedOutput]=await pipeline.sql('SELECT output_key FROM dp_translation WHERE content_hash=?',htmlHash);
    const recovered=JSON.parse(await pipeline.get(repairedOutput.output_key));
    assert.match(recovered.text,/<p>內文 <a href="https:\/\/example.com\/article">超連結<\/a><\/p>/);

    const longSource=JSON.stringify({title:'Long article',content:'A'.repeat(1950)+'\n\n'+'B'.repeat(1250)});
    const longHash=await hash(longSource);
    await pipeline.put('o/'+longHash,longSource);
    await pipeline.sql("INSERT INTO dp_translation(content_hash,source_key,state) VALUES(?,?,'ready')",longHash,'o/'+longHash);
    upstream='checkpoint-retry';
    assert.deepEqual(await rpc({scheduled:true}),{status:'retry-scheduled',reason:'incomplete-model-response'});
    const [retry]=await pipeline.sql('SELECT state,review_reason,retry_count,next_attempt_ms FROM dp_translation WHERE content_hash=?',longHash);
    assert.equal(retry.state,'ready');
    assert.equal(retry.review_reason,'incomplete-model-response');
    assert.equal(retry.retry_count,1);
    assert.ok(retry.next_attempt_ms>Date.now());
    await pipeline.sql('UPDATE dp_translation SET next_attempt_ms=0 WHERE content_hash=?',longHash);
    assert.deepEqual(await rpc({scheduled:true}),{status:'archive-queued'});
    assert.deepEqual([...partCalls].sort(),['A','B','B']);
  } finally { await mf.dispose(); }
});
