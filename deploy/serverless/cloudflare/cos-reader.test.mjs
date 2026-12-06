import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hash} from './pipeline.mjs';
import {createCosReader} from './cos-reader.mjs';

test('Guangzhou reader protects objects and returns a verified last good snapshot',async()=>{
  const host='a.example.invalid', handle='a'.repeat(32), token='T'.repeat(43);
  const current='<feed><id>example</id><title>new</title></feed>';
  const previous='<feed><id>example</id><title>old</title></feed>';
  const currentHash=await hash(current), previousHash=await hash(previous), capability=await hash(token);
  let reads=0, corrupt=false;
  const read=createCosReader({hostname:host,tokenHashFor:async id=>id===handle?capability:null,storage:{
    async head(){reads++;return {version:1,resource:handle,current:{sha256:currentHash,modified:'2026-12-05'},previous:{sha256:previousHash,modified:'2026-12-04'}};},
    async object(key){reads++;return key==='o/'+currentHash?(corrupt?'bad':current):previous;},
  }});
  const request=(value=token,options)=>new Request('https://'+host+'/'+handle+'/'+value,options);
  assert.equal((await read(request('X'.repeat(43)))).status,404);
  assert.equal(reads,0);
  const valid=await read(request());assert.equal(valid.status,200);assert.equal(await valid.text(),current);
  assert.equal(valid.headers.get('cache-control'),'no-store');
  assert.equal((await read(request(token,{headers:{'if-none-match':valid.headers.get('etag')}}))).status,304);
  corrupt=true;
  const recovery=await read(request(token,{headers:{'if-none-match':valid.headers.get('etag')}}));
  assert.equal(recovery.status,200);assert.equal(await recovery.text(),previous);
  assert.equal(recovery.headers.get('etag'),'"'+previousHash+'"');
});

test('reader Worker signs GETs for the pinned manifest and falls back on failed readback', async () => {
  const { configureReader } = await import('./cos-reader-worker.mjs');
  const handle = 'a'.repeat(32);
  const token = 'T'.repeat(43);
  const current = '<feed><title>Current</title></feed>';
  const previous = '<feed><title>Previous</title></feed>';
  const currentHash = await hash(current);
  const previousHash = await hash(previous);
  const manifest = JSON.stringify({
    version: 1, resource: handle,
    current: {sha256: currentHash, modified: '2026-12-05'},
    previous: {sha256: previousHash, modified: '2026-12-04'},
  });
  const manifestHash = await hash(manifest);
  const objects = new Map([[manifestHash, manifest], [currentHash, current], [previousHash, previous]]);
  const requests = [];
  const host = 'rss.example.invalid';
  const prefix = '0123456789abcdef/';
  const cosHost = 'synthetic-1250000000.cos.ap-guangzhou.myqcloud.com';
  const read = configureReader({
    READER_HOST: host,
    READER_FEEDS: JSON.stringify({[handle]: {tokenHash: await hash(token), manifestSha256: manifestHash}}),
    READER_COS_KEY: JSON.stringify({kind: 'scoped-cam-key', principalClass: 'dedicated-subuser', id: 'reader-fixture', key: 'synthetic-key'}),
    COS_BUCKET: 'synthetic-1250000000',
    COS_PREFIX: prefix,
    COS_PRIVATE_VERIFIED: 'yes',
    COS_VERSIONING_DISABLED_VERIFIED: 'yes',
  }, async (url, options) => {
    const target = new URL(url);
    assert.equal(target.hostname, cosHost);
    assert.equal(options.method, 'GET');
    assert.match(options.headers.authorization, /q-ak=reader-fixture&/);
    const key = target.pathname.slice(('/' + prefix + 'o/').length);
    assert.equal(target.pathname, '/' + prefix + 'o/' + key);
    requests.push(key);
    return objects.has(key) ? new Response(objects.get(key)) : new Response(null, {status: 404});
  });

  const url = 'https://' + host + '/' + handle + '/';
  assert.equal((await read(new Request(url + 'X'.repeat(43)))).status, 404);
  assert.deepEqual(requests, []);
  const first = await read(new Request(url + token));
  assert.equal(first.status, 200);
  assert.equal(await first.text(), current);
  assert.deepEqual(requests, [manifestHash, currentHash]);
  const conditional = new Request(url + token, {headers: {'if-none-match': first.headers.get('etag')}});
  assert.equal((await read(conditional)).status, 304);
  objects.set(currentHash, 'corrupt');
  const fallback = await read(conditional);
  assert.equal(fallback.status, 200);
  assert.equal(await fallback.text(), previous);
  objects.set(manifestHash, '{}');
  assert.equal((await read(conditional)).status, 503);
});
