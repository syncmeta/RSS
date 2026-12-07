import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {ArchiveOutbox} from './cos-archive.mjs';
import {publishNextFeed} from './cos-publication.mjs';
import {hash,parseAtom,Pipeline} from './pipeline.mjs';
import {normalizePublisherFeed} from './publisher-feed.mjs';

test('uses Geekpark public bylines without exposing account fields', async () => {
  const source={url:'https://mainssl.geekpark.net/api/v1/columns/179',title:'Geekpark',format:'geekpark-column'};
  const listing=()=>Response.json({column:{posts:[{id:101}]}});
  const article=authors=>async()=>Response.json({post:{
    title:'Article',published_timestamp:1796500800,content:'<p>Body</p>',authors,
  }});
  const without=await normalizePublisherFeed(listing(),source,article([]));
  const withAuthors=await normalizePublisherFeed(listing(),source,article([
    {nickname:'极客老友',email:'person@example.test'},{nickname:'极客公园'},
  ]));
  const text=await withAuthors.text();
  const published=parseAtom(text);
  assert.deepEqual(published.root.entry.author,[{name:'极客老友'},{name:'极客公园'}]);
  assert.deepEqual(published.items,parseAtom(await without.text()).items);
  assert.equal(text.includes('person@example.test'),false);
});

test('publishes Chinese originals and adds translations as they arrive for the same upstream snapshot', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    name:'publication-test',script:'export default {fetch(){return new Response(null)}}',
    modules:true,compatibilityDate:'2026-12-05',d1Databases:{STATE:'publication'},
    r2Buckets:{ATOMS:'publication'},telemetry:{enabled:false},
  }));
  try {
    const db = await mf.getD1Database('STATE');
    await db.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    const source = {
      url:'https://publisher.example/rss',title:'Publisher example',
    };
    const rss = '<rss version="2.0"><channel><title>Sample</title><item><guid>stable-id</guid><link>https://publisher.example/current?utm_source=rss</link><title>Hello</title><pubDate>Sat, 05 Dec 2026 12:00:00 GMT</pubDate><description>Test content</description></item><item><guid>another-id</guid><title>Pending original</title><pubDate>Sat, 05 Dec 2026 11:00:00 GMT</pubDate><description>Original body</description></item></channel></rss>';
    const legacyBody = await (await normalizePublisherFeed(new Response(rss), source)).text();
    const withAuthors = rss.replace('<rss version="2.0">', '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">')
      .replace('<title>Hello</title>', '<title>Hello</title><dc:creator>Alice &amp; Bob</dc:creator><dc:creator>Carol</dc:creator>');
    const body = await (await normalizePublisherFeed(new Response(withAuthors), source)).text();
    const bodyKey = 'o/'+await hash(body);
    const items = parseAtom(body).items;
    assert.deepEqual(items,parseAtom(legacyBody).items);
    const r2 = await mf.getR2Bucket('ATOMS');
    const p = new Pipeline(db,r2,{additionalSources:{native:source.url,translated:source.url}});
    const archived = new Map([[bodyKey,body]]);
    const feeds = new Map();
    const cos = {
      async verify(key) {assert.ok(archived.has(key));return {text:archived.get(key)};},
      async deliver(key,value) {archived.set(key,value);return {version:'verified'};},
      async publishFeed(key,value) {feeds.set(key,value);},
    };
    for (const [letter,ref] of [['a','native'],['b','translated']]) {
      const feed = letter.repeat(32), head = await hash(feed+'|'+bodyKey);
      await p.addFeed(feed,ref,letter.repeat(64));
      await p.sql('INSERT INTO dp_snapshot(id,feed,body_key,etag) VALUES(?,?,?,?)',head,feed,bodyKey,'etag');
      await p.sql('UPDATE dp_feed SET head=?,enabled=1 WHERE handle=?',head,feed);
      for (const item of items) {
        const articleHash = await hash(item.json);
        await p.sql('INSERT INTO dp_item(feed,wire_id,published) VALUES(?,?,?)',feed,item.id,item.published);
        await p.sql('INSERT INTO dp_revision(feed,wire_id,content_hash,object_key) VALUES(?,?,?,?)',
          feed,item.id,articleHash,'o/'+articleHash);
      }
    }
    await p.put(bodyKey,body);
    await p.sql("INSERT INTO dp_archive(object_key,sha256,state) VALUES(?,?,'done')",bodyKey,bodyKey.slice(2));

    const modes = {native:'original',translated:'translate'};
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'published'});
    assert.equal(feeds.get('a'.repeat(64)),body);
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'waiting-translation'});
    assert.equal(feeds.has('b'.repeat(64)),false);

    const storeTranslation = async (item,title,format) => {
      const articleHash = await hash(item.json);
      const translation = JSON.stringify({source:articleHash,title,text:format==='html' ? '<p>已译正文</p>' : '已译正文',format});
      const outputKey = 'o/'+await hash(translation);
      await p.sql("INSERT INTO dp_translation(content_hash,source_key,output_key,state) VALUES(?,?,?,'done')",
        articleHash,'o/'+articleHash,outputKey);
      return {outputKey,translation};
    };
    const first = await storeTranslation(items[0],'已译标题');
    await p.put(first.outputKey,first.translation);
    await p.sql('INSERT INTO dp_archive(object_key,sha256) VALUES(?,?)',first.outputKey,first.outputKey.slice(2));
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'idle'});
    assert.equal((await new ArchiveOutbox(p,cos).drainOne(first.outputKey)).verified,true);
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'published'});
    const translated = parseAtom(feeds.get('b'.repeat(64))).root.entry;
    assert.equal(translated.id,'stable-id');
    assert.equal(translated.title,'已译标题');
    assert.deepEqual(translated.author,[{name:'Alice & Bob'},{name:'Carol'}]);
    assert.equal(translated.content['#text'],'已译正文');
    assert.equal(feeds.get('b'.repeat(64)).includes('Pending original'),false);
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'idle'});
    const second = await storeTranslation(items[1],'另一篇','html');
    archived.set(second.outputKey,second.translation);
    await p.sql("INSERT INTO dp_archive(object_key,sha256,state) VALUES(?,?,'done')",second.outputKey,second.outputKey.slice(2));
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'published'});
    assert.deepEqual(parseAtom(feeds.get('b'.repeat(64))).items.map(item=>item.id),items.map(item=>item.id));
    const rich= parseAtom(feeds.get('b'.repeat(64))).root.entry[1];
    assert.equal(rich.content['@_type'],'html');
    assert.equal(rich.content['#text'],'<p>已译正文</p>');

    const replacedHash=await hash(items[0].json);
    const upgraded=JSON.stringify({source:replacedHash,title:'已译标题',text:'<h2>段落</h2>',format:'html'});
    const upgradedKey='o/'+await hash(upgraded);
    archived.set(upgradedKey,upgraded);
    await p.sql("INSERT INTO dp_archive(object_key,sha256,state) VALUES(?,?,'done')",upgradedKey,upgradedKey.slice(2));
    await p.sql('UPDATE dp_translation SET output_key=? WHERE content_hash=?',upgradedKey,replacedHash);
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'published'});
    assert.equal(parseAtom(feeds.get('b'.repeat(64))).root.entry[0].content['#text'],'<h2>段落</h2>');

    const oldFeed = await (await normalizePublisherFeed(new Response('<rss version="2.0"><channel><title>Archive</title><item><guid>legacy-current</guid><link>https://publisher.example/current</link><title>Duplicate</title><pubDate>Sat, 05 Dec 2026 12:00:00 GMT</pubDate><description>Old copy</description></item><item><guid>legacy-only</guid><title>历史译文</title><pubDate>Fri, 04 Dec 2026 11:00:00 GMT</pubDate><description>历史正文</description></item></channel></rss>'),source)).text();
    const historyKey = 'o/'+await hash(oldFeed);
    archived.set(historyKey,oldFeed);
    for (const id of ['a','b']) {
      await p.sql('INSERT INTO dp_history(feed,body_key) VALUES(?,?)',id.repeat(32),historyKey);
    }
    const iconPage = 'https://images.example/sample.html';
    const metadata = {homepage:source.url,iconPage};
    for (const id of ['a','b']) {
      assert.deepEqual(await publishNextFeed(p,cos,modes,{artwork:{native:metadata,translated:metadata}}),{publication:'published'});
      const published = parseAtom(feeds.get(id.repeat(64)));
      assert.deepEqual(published.items.map(item=>item.id),
        ['stable-id','another-id','legacy-only']);
      assert.equal(published.root.link['@_href'],iconPage);
      assert.deepEqual(published.root.entry[0].author,[{name:'Alice & Bob'},{name:'Carol'}]);
      assert.deepEqual(published.root.entry[2].author,{name:'Sample'});
    }
    assert.deepEqual(await publishNextFeed(p,cos,modes),{publication:'idle'});
  } finally {
    await mf.dispose();
  }
});
