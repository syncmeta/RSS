import {createHash,createHmac} from 'node:crypto';
import {Pipeline,parseAtom} from './pipeline.mjs';
import {archiveClient} from './credentials.mjs';
import {imageUrl,referencedMedia} from './article-media.mjs';
import artwork from './feed-artwork.json' with {type:'json'};

const maxBytes=16*1024*1024;
const limit=4;
const sixHours=6*60*60_000;
const imageHeaders={Accept:'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8'};
const nytHosts=new Set(['static01.nyt.com','static01.nytimes.com','static.nytimes.com']);
const headSql=[
  'SELECT f.handle,f.head,s.body_key,f.source_ref,CASE WHEN c.snapshot=f.head THEN c.cursor ELSE 0 END AS cursor',
  'FROM dp_feed f JOIN dp_snapshot s ON s.id=f.head AND s.feed=f.handle',
  'LEFT JOIN dp_media_scan c ON c.feed=f.handle',
  'WHERE f.enabled=1 AND f.restore_session IS NULL AND (c.snapshot IS NOT f.head OR c.cursor>=0)',
  'ORDER BY (c.snapshot IS f.head) DESC,f.handle LIMIT 1',
].join(' ');

async function scanFeed(pipeline) {
  const [feed]=await pipeline.sql(headSql);
  if (!feed) return 0;
  const body=await pipeline.get(feed.body_key);
  const entries=parseAtom(body).root.entry;
  const items=Array.isArray(entries) ? entries : [entries];
  const segment=items.slice(feed.cursor,feed.cursor+16);
  const urls=[...referencedMedia(segment,artwork[feed.source_ref]?.homepage)];
  const next=feed.cursor+segment.length<items.length ? feed.cursor+segment.length : -1;
  const values=JSON.stringify(urls);
  await pipeline.batch([
    ["INSERT OR IGNORE INTO dp_media(url) SELECT value FROM json_each(?)",values],
    ["INSERT OR IGNORE INTO dp_media_feed(url,feed) SELECT value,? FROM json_each(?)",feed.handle,values],
    ["INSERT INTO dp_media_scan(feed,snapshot,cursor) VALUES(?,?,?) ON CONFLICT(feed) DO UPDATE SET snapshot=excluded.snapshot,cursor=excluded.cursor",
      feed.handle,feed.head,next],
  ]);
  return urls.length;
}

function extension(data) {
  const ascii=(start,end)=>String.fromCharCode(...data.subarray(start,end));
  if (data[0]===255 && data[1]===216 && data[2]===255) return ['jpg','image/jpeg'];
  if (data[0]===137 && ascii(1,4)==='PNG' && data[4]===13 && data[5]===10 && data[6]===26 && data[7]===10)
    return ['png','image/png'];
  if (['GIF87a','GIF89a'].includes(ascii(0,6))) return ['gif','image/gif'];
  if (ascii(0,4)==='RIFF' && ascii(8,12)==='WEBP') return ['webp','image/webp'];
  if (ascii(4,8)==='ftyp' && ['avif','avis'].includes(ascii(8,12))) return ['avif','image/avif'];
  if (data[0]===0 && data[1]===0 && data[2]===1 && data[3]===0) return ['ico','image/x-icon'];
  if (ascii(0,2)==='BM') return ['bmp','image/bmp'];
  if ((ascii(0,2)==='II' && data[2]===42 && data[3]===0)||(ascii(0,2)==='MM'&&data[2]===0&&data[3]===42))
    return ['tif','image/tiff'];
  throw Error('media-format');
}

async function fetchImage(input, fetchImpl) {
  let url=imageUrl(input);
  for (let redirects=0;url&&redirects<5;redirects++) {
    const response=await fetchImpl(url,{headers:imageHeaders,redirect:'manual',signal:AbortSignal.timeout(20000)});
    if (response.status>=300 && response.status<400 && response.headers.get('location')) {
      url=imageUrl(response.headers.get('location'),url);
      await response.body?.cancel();
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      const error=Error('media-origin');
      error.http=response.status;
      throw error;
    }
    if (Number(response.headers.get('content-length'))>maxBytes) {
      await response.body.cancel();
      throw Error('media-size');
    }
    const chunks=[];
    let size=0;
    for await (const chunk of response.body) {
      size+=chunk.length;
      if (size>maxBytes) throw Error('media-size');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks,size);
  }
  throw Error('media-origin');
}

async function saveImage(pipeline,archive,keySecret,row,fetchImpl) {
  try {
    const original=new URL(row.url);
    const retryWithVariant=row.attempts>1 && nytHosts.has(original.hostname) &&
      original.pathname.startsWith('/images/') && !original.search;
    const source=retryWithVariant ? 'https://i0.wp.com/'+original.hostname+original.pathname+'?ssl=1' : row.url;
    const image=await fetchImage(source,fetchImpl);
    const [suffix,mime]=extension(image);
    const sha=createHash('sha256').update(image).digest('hex');
    const name=createHmac('sha256',keySecret).update(sha).digest('hex');
    const key='feeds/media/'+name+'.'+suffix;
    await archive.publishMedia(key,image,mime,sha);
    await pipeline.sql(
      "UPDATE dp_media SET state='done',object_key=?,bytes=?,sha256=?,error=NULL,owner=NULL,lease_until=NULL WHERE url=? AND owner=?",
      key,image.length,sha,row.url,row.owner);
    return ['saved',image.length];
  } catch (error) {
    const permanent=['media-format','media-size'].includes(error.message)||[404,410].includes(error.http);
    const state=permanent||row.attempts>=5 ? 'failed' : 'ready';
    const code=['media-format','media-size','media-write','media-origin'].includes(error.message) ? error.message : 'media-retry';
    await pipeline.sql(
      'UPDATE dp_media SET state=?,error=?,next_ms=?,owner=NULL,lease_until=NULL WHERE url=? AND owner=?',
      state,code,pipeline.now()+Math.min(sixHours,60_000*2**row.attempts),row.url,row.owner);
    return [state==='failed' ? 'failed' : 'retry',0];
  }
}

export async function archiveArticleMedia(env,{scan=false,fetchImpl=fetch,now=()=>Date.now()}={}) {
  if(env.MEDIA_ENABLED!=='yes'||!/^[a-f0-9]{64}$/.test(env.MEDIA_KEY??''))return {enabled:false};
  const pipeline=new Pipeline(env.STATE,env.ATOMS,{now});
  const [control]=await pipeline.sql("SELECT paused FROM dp_control WHERE role='media'");
  if (control?.paused===1) return {paused:true};
  let discovered=0;
  if (scan) discovered=await scanFeed(pipeline);
  const time=now();
  await pipeline.sql("UPDATE dp_media SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'ready' END,owner=NULL,lease_until=NULL WHERE state='running' AND lease_until<=?",time);
  const owner=crypto.randomUUID();
  const claimed=await pipeline.sql(
    "UPDATE dp_media SET state='running',owner=?,lease_until=?,attempts=attempts+1 WHERE url IN (SELECT url FROM dp_media WHERE state='ready' AND next_ms<=? ORDER BY next_ms,url LIMIT ?) AND state='ready' RETURNING url,owner,attempts",
    owner,time+5*60_000,time,limit);
  const results={discovered,claimed:claimed.length,saved:0,retry:0,failed:0,bytes:0};
  if (!claimed.length) return results;
  const archive=await archiveClient(env,{fetchImpl,now});
  const secret=Buffer.from(env.MEDIA_KEY,'hex');
  for (const row of claimed) {
    const [outcome,bytes]=await saveImage(pipeline,archive,secret,row,fetchImpl);
    results[outcome]++;
    results.bytes+=bytes;
  }
  return results;
}

export async function importArticleMedia(env,manifestKey) {
  if(env.MEDIA_ENABLED!=='yes'||!/^[a-f0-9]{64}$/.test(env.MEDIA_KEY??''))return {enabled:false};
  const archive=await archiveClient(env);
  const {text}=await archive.verify(manifestKey,{timeoutMs:30000});
  const items=JSON.parse(text);
  if(!Array.isArray(items)||items.length>4000)throw Error('invalid-media-manifest');
  const stored=[];
  const pending=[];
  const secret=Buffer.from(env.MEDIA_KEY,'hex');
  for(const item of items){
    const archived=Array.isArray(item);
    const url=imageUrl(archived?item[0]:item,undefined,{knownHost:!archived});
    if(!url)continue;
    if(!archived){
      pending.push(url);
      continue;
    }
    const [,key,bytes,sha]=item;
    if(!/^[a-f0-9]{64}$/.test(sha??'')||!Number.isInteger(bytes)||bytes<1||
       !/^feeds\/media\/[a-f0-9]{64}\.[a-z]{3,4}$/.test(key??''))throw Error('invalid-media-record');
    if(key.slice(12,76)!==createHmac('sha256',secret).update(sha).digest('hex'))throw Error('invalid-media-key');
    stored.push([url,key,bytes,sha]);
  }
  const pipeline=new Pipeline(env.STATE,env.ATOMS);
  const statement=[
    "INSERT INTO dp_media(url,object_key,bytes,sha256,state)",
    "SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),'done'",
    "FROM json_each(?) WHERE true",
    "ON CONFLICT(url) DO UPDATE SET object_key=excluded.object_key,bytes=excluded.bytes,sha256=excluded.sha256,",
    "state='done',error=NULL,owner=NULL,lease_until=NULL WHERE dp_media.state<>'done'",
  ].join(' ');
  for(let i=0;i<stored.length;i+=180)await pipeline.sql(statement,JSON.stringify(stored.slice(i,i+180)));
  for(let i=0;i<pending.length;i+=180){
    await pipeline.sql('INSERT OR IGNORE INTO dp_media(url) SELECT value FROM json_each(?)',JSON.stringify(pending.slice(i,i+180)));
  }
  return {stored:stored.length,pending:pending.length};
}
