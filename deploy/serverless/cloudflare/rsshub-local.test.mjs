import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {Miniflare,convertV4MiniflareOptions,Response as MFResponse} from 'miniflare';
import {XMLParser} from 'fast-xml-parser';

test('pinned RSSHub bundle renders allowlisted Atom and blocks other routes', {skip:!process.env.RSSHUB_TEST_DIST},async()=>{
  const root=resolve(process.env.RSSHUB_TEST_DIST);
  const chunks=(await readdir(root)).filter(name=>name.endsWith('.mjs')&&name!=='rsshub-worker.mjs');
  const entry={type:'ESModule',path:join(root,'rsshub-worker.mjs'),
    contents:await readFile(new URL('./rsshub-worker.mjs',import.meta.url),'utf8')};
  const modules=[entry,...chunks.map(name=>({type:'ESModule',path:join(root,name)}))];
  let outbound=0;
  const mf=new Miniflare(convertV4MiniflareOptions({name:'rsshub-pinned-local',host:'127.0.0.1',modules,modulesRoot:root,compatibilityDate:'2026-12-05',compatibilityFlags:['global_fetch_strictly_public'],
    durableObjects:{ROUTES:{className:'RSSHubRoutes',useSQLite:true}},kvNamespaces:['CACHE'],telemetry:{enabled:false},outboundService(request){
    const url=new URL(request.url);
    assert.equal(url.origin,'https://www.anthropic.com');outbound++;
    if(url.pathname==='/news')return new MFResponse('<div data-listing-row><a class="Card_title-link" href="/news/synthetic-post">News sample</a><time>Dec 5, 2026</time></div>');
    assert.equal(url.pathname,'/news/synthetic-post');
    return new MFResponse('<main id="main-content"><p>Example full text.</p></main>');
  }}));
  try {
    for(const suffix of ['/not-allowed?format=atom','/anthropic/news','/anthropic/news?format=atom&key=example'])assert.equal((await mf.dispatchFetch('http://rsshub.internal.invalid'+suffix)).status,404);
    assert.equal(outbound,0);
    const atom=await mf.dispatchFetch('http://rsshub.internal.invalid/anthropic/news?format=atom');
    assert.equal(atom.status,200);
    const doc=new XMLParser().parse(await atom.text());
    assert.equal(doc.feed.entry.title,'News sample');
    assert.match(String(doc.feed.entry.content),/Example full text/);
    assert.equal(outbound,2);
  } finally { await mf.dispose(); }
});
