import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {build} from 'esbuild';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';

test('an actual local Durable Object alarm schedules the private Worker and can be stopped',async()=>{
  const target = new URL('./alarm-worker.mjs',import.meta.url);
  const bundle = await build({entryPoints:[target.pathname],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers','node:*']});
  const mf = new Miniflare(convertV4MiniflareOptions({name:'personal-alarm-local',host:'127.0.0.1',modules:true,
    script:bundle.outputFiles[0].text,compatibilityDate:'2026-12-05',compatibilityFlags:['nodejs_compat'],
    bindings:{SCHEDULE_ENABLED:'yes',TRANSLATION_ENABLED:'no',RSSHUB_ROUTES:{},
      PUBLISHER_PRIVATE_SOURCES:JSON.stringify({'publisher-test':{
        url:'https://example.com/rss',title:'Test newsletter',id:'urn:personal-rss:test',mailbox:'test',mailTo:'test@example.com',
      }})},
    d1Databases:{STATE:'alarm-d1'},r2Buckets:{ATOMS:'alarm-r2'},
    kvNamespaces:['NEWSLETTER_ITEMS'],
    durableObjects:{SCHEDULE_ALARM:{className:'PersonalRssAlarm',useSQLite:true}},telemetry:{enabled:false}}));
  try {
    const db=await mf.getD1Database('STATE');
    await db.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    await db.prepare('INSERT INTO dp_control(role,paused) VALUES(?,0)').bind('fetch').run();
    const namespace=await mf.getDurableObjectNamespace('SCHEDULE_ALARM');
    const instance=namespace.get(namespace.idFromName('fetch'));
    const start=await instance.start('fetch');assert.equal(start.armed,true);assert.equal(start.role,'fetch');
    assert.equal((await instance.start('fetch')).armed,true);
    let row;
    for (let i=0;i<40&&!row;i++) {
      await delay(100);
      row=await db.prepare('SELECT id FROM dp_tick LIMIT 1').first();
    }
    assert.match(row?.id??'',/^fetch:\d+$/);
    const active=await instance.status();assert.equal(active.armed,true);assert.equal(active.role,'fetch');
    assert.equal((await instance.stop()).armed,false);
    const stopped=await instance.status();assert.equal(stopped.armed,false);assert.equal(stopped.role,null);
    const response=await mf.dispatchFetch('https://local.invalid/v1/work',{method:'POST'});
    assert.equal(response.status,404);
    assert.equal(await response.text(),'');
    const newsletters=namespace.get(namespace.idFromName('newsletter'));
    const mail='Subject: Example\r\nMessage-ID: <sample@example.com>\r\n\r\nNewsletter';
    const rejection=await newsletters.storeNewsletter({to:'test@example.com',from:'sender@example.com',
      rawSize:mail.length,raw:new Response(mail).body,date:'Sun, 06 Dec 2026 12:00:00 GMT'});
    assert.equal(rejection,null);
    const inbox=await mf.getKVNamespace('NEWSLETTER_ITEMS');
    assert.equal((await inbox.list({prefix:'item:test:'})).keys.length,1);
  } finally {await mf.dispose();}
});
