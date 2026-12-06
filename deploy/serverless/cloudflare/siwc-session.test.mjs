import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('Workerd session serializes rotation and never replays an ambiguous refresh',async()=>{
  const clientId='oaiapp_synthetic_test';
  const scope='offline_access resource.invoke chatgpt.tokens.use.direct';
  const grant=(name)=>({clientId,accessToken:'mock.synthetic.initial-access',refreshToken:'synthetic-refresh-'+name,
    expiresAt:Date.now()+30000,scope});
  const requests=[];
  let catalogs=0;
  const bundle=await build({entryPoints:[new URL('./alarm-worker.mjs',import.meta.url).pathname],bundle:true,write:false,
    format:'esm',platform:'browser',external:['cloudflare:workers','node:*']});
  const mf=new Miniflare(convertV4MiniflareOptions({name:'direct-siwc-session-test',host:'127.0.0.1',modules:true,
    script:bundle.outputFiles[0].text,compatibilityDate:'2026-12-05',compatibilityFlags:['nodejs_compat'],
    bindings:{SIWC_ENABLED:'yes',SIWC_CLIENT_ID:clientId,SIWC_STATE_KEY:'ab'.repeat(32),
      SIWC_MODEL_SELECTION:'latest-sol',SIWC_MODEL:'gpt-6.2-sol'},
    durableObjects:{SIWC_SESSION:{className:'SiwcSession',useSQLite:true}},telemetry:{enabled:false},
    outboundService:async request=>{
      if (request.url==='https://api.openai.com/v1/models') {
        assert.equal(request.method,'GET');
        assert.equal(request.headers.get('authorization'),'Bearer mock.synthetic.rotated-access');
        catalogs++;
        return Response.json({models:[
          {visibility:'list',slug:'gpt-6.2-sol'},
          {visibility:'list',slug:'gpt-6.10-sol'},
          {visibility:'hidden',slug:'gpt-7-sol'},
          {visibility:'list',slug:'gpt-7-sol-healthcare'},
          {visibility:'list',slug:'gpt-7-astra'},
        ]});
      }
      assert.equal(request.url,'https://auth.openai.com/oauth/token');
      assert.equal(request.method,'POST');
      const form=new URLSearchParams(await request.text());
      assert.deepEqual([...form.keys()],['grant_type','client_id','refresh_token','resource']);
      assert.equal(form.get('grant_type'),'refresh_token');
      assert.equal(form.get('client_id'),clientId);
      assert.equal(form.get('resource'),'https://api.openai.com/v1');
      const refresh=form.get('refresh_token');
      requests.push(refresh);
      if (refresh.endsWith('lost')) return new Response(null,{status:502});
      if (refresh.endsWith('revoked')) return Response.json({error:'invalid_grant'},{status:400});
      if (refresh.endsWith('limited')) return new Response(null,{status:429});
      assert.equal(refresh,'synthetic-refresh-rotate');
      return Response.json({token_type:'Bearer',access_token:'mock.synthetic.rotated-access',
        refresh_token:'synthetic-replacement-token',expires_in:3600});
    },
  }));
  try {
    const ns=await mf.getDurableObjectNamespace('SIWC_SESSION');
    const actor=name=>ns.get(ns.idFromName(name));
    const serial=actor('rotate');
    assert.equal((await serial.forTranslation()).status,'authorization-required');
    assert.equal((await serial.install({...grant('rotate'),scope:'offline_access'})).status,'invalid-grant');
    const expired={...grant('rotate'),expiresAt:Date.now()-1000};
    assert.equal((await serial.install(expired)).status,'invalid-grant');
    assert.equal((await serial.install(expired,'bootstrap-test')).status,'installed');
    const duplicates=await Promise.all(Array.from({length:5},()=>serial.forTranslation()));
    assert.deepEqual(requests,['synthetic-refresh-rotate']);
    for(const result of duplicates){assert.equal(result.status,'ready');assert.equal(result.accessToken,'mock.synthetic.rotated-access');}
    assert.equal(duplicates.filter(result=>result.renewed).length,1);
    assert.equal((await serial.install(expired,'bootstrap-test')).status,'already-installed');
    assert.equal((await serial.forTranslation()).accessToken,'mock.synthetic.rotated-access');
    assert.equal((await serial.forScheduledTranslation()).model,'gpt-6.10-sol');
    assert.equal((await serial.forScheduledTranslation()).model,'gpt-6.10-sol');
    assert.equal(catalogs,1);
    for(const [name,status] of [['lost','refresh-outcome-unknown'],['revoked','authorization-required'],['limited','refresh-backoff']]){
      assert.equal((await actor(name).install(grant(name))).status,'installed');
      assert.equal((await actor(name).forTranslation()).status,status);
      assert.equal((await actor(name).forTranslation()).status,status);
    }
    assert.deepEqual(requests,['synthetic-refresh-rotate','synthetic-refresh-lost','synthetic-refresh-revoked','synthetic-refresh-limited']);
  } finally {await mf.dispose();}
});
