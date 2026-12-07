// Independent local preview. Not wired into any live Worker or public endpoint.
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {PUBLISHER_ATOM_GENERATOR} from './publisher-feed.mjs';
const enc=new TextEncoder();
export async function hash(s){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
const sources={'codex-public-atom':'https://github.com/openai/codex/releases.atom','anthropic-news':'https://www.anthropic.com/news','anthropic-engineering':'https://www.anthropic.com/engineering'};
export function parseAtom(body,{maxBytes=2*1024*1024,maxEntries=100}={}){
 if(enc.encode(body).length>maxBytes||/<!DOCTYPE|<!ENTITY/i.test(body)||XMLValidator.validate(body)!==true)throw Error('parse');
 const root=new XMLParser({ignoreAttributes:false,parseTagValue:false,trimValues:false}).parse(body).feed;
 if(!root||root['@_xmlns']!=='http://www.w3.org/2005/Atom')throw Error('parse');
 const entries=Array.isArray(root.entry)?root.entry:root.entry?[root.entry]:[];
 if(!entries.length||entries.length>maxEntries)throw Error('parse');
 const publisherAtom=root.generator===PUBLISHER_ATOM_GENERATOR;
 const ids=new Set();
 const items=entries.map(entry=>{
  const {id}=entry, date=entry.published||entry.updated;
  if(typeof id!=='string'||!id||id.length>4096||ids.has(id)||!Number.isFinite(Date.parse(date)))throw Error('parse');
  ids.add(id);
  // Normalized publisher items were archived without a byline. Keep their existing revision and translation hashes.
  const {author,...content}=entry;
  return {id,published:date,json:JSON.stringify(publisherAtom ? content : entry)};
 });
 return {root,items,modified:Number.isFinite(Date.parse(root.updated))?new Date(root.updated).toUTCString():null};
}
export class Pipeline{
 constructor(db,r2,{fetchSource=fetch,transformResponse=async(_ref,r)=>r,now=()=>Date.now(),intervalMs=14400000,enabledOnly=false,additionalSources={},queueTranslations=false,translationSources=null}={}){this.db=db;this.r2=r2;this.fetchSource=fetchSource;this.transformResponse=transformResponse;this.now=now;this.intervalMs=intervalMs;this.enabledOnly=enabledOnly;this.sources={...sources,...additionalSources};this.queueTranslations=queueTranslations;this.translationSources=translationSources;this.stats={sql_calls:0,rows_read:0,rows_written:0,r2_a:0,r2_b:0,source_requests:0};}
 resetStats(){for(const k in this.stats)this.stats[k]=0;}
 async sql(query,...args){const r=await this.db.prepare(query).bind(...args).all();this.record(r);return r.results;}
 record(r){this.stats.sql_calls++;this.stats.rows_read+=r.meta.rows_read;this.stats.rows_written+=r.meta.rows_written;}
 async batch(statements){const rs=await this.db.batch(statements.map(([s,...v])=>this.db.prepare(s).bind(...v)));for(const r of rs)this.record(r);return rs;}
 async put(key,text){this.stats.r2_a++;await this.r2.put(key,text,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{cacheControl:'no-store'}});}
 async get(key){this.stats.r2_b++;const r=await this.r2.get(key);if(!r)throw Error('storage');return r.text();}
 async addFeed(handle,sourceRef,tokenHash){if(!/^[a-f0-9]{32}$/.test(handle)||!Object.hasOwn(this.sources,sourceRef)||!/^[a-f0-9]{64}$/.test(tokenHash))throw Error('config');await this.sql('INSERT INTO dp_feed(handle,source_ref,token_hash) VALUES(?,?,?)',handle,sourceRef,tokenHash);}
 async schedule(feed,when=this.now()){
  // Completed schedules can restart; live leases and permanent failures cannot.
  await this.sql("INSERT INTO dp_job(feed,state,next_ms) VALUES(?,'ready',?) ON CONFLICT(feed) DO UPDATE SET state='ready',attempts=0,next_ms=excluded.next_ms,error=NULL,owner=NULL,lease_until=NULL WHERE dp_job.state='done'",feed,when);
 }
 async claim(){const now=this.now(),owner=crypto.randomUUID();await this.sql("UPDATE dp_job SET state='dead',owner=NULL,lease_until=NULL,error='timeout' WHERE state='running' AND lease_until<=? AND attempts>=5",now);const rows=await this.sql("UPDATE dp_job SET state='running',owner=?,lease_until=?,attempts=attempts+1 WHERE feed=(SELECT feed FROM dp_job WHERE ((state='ready' AND next_ms<=?) OR (state='running' AND lease_until<=?)) AND attempts<5 AND (?=0 OR EXISTS(SELECT 1 FROM dp_feed f WHERE f.handle=dp_job.feed AND f.enabled=1 AND f.restore_session IS NULL)) ORDER BY next_ms,feed LIMIT 1) RETURNING *",owner,now+60000,now,now,this.enabledOnly?1:0);return rows[0]||null;}
 async settle(job,error=null){const dead=['denied','parse'].includes(error)||job.attempts>=5;await this.sql("UPDATE dp_job SET state=?,next_ms=?,lease_until=NULL,owner=NULL,error=? WHERE feed=? AND owner=? AND state='running'",error?(dead?'dead':'ready'):'done',this.now()+(error?Math.min(3600000,60000*2**(job.attempts-1)):this.intervalMs),error,job.feed,job.owner);}
 async retryDead(feed){await this.sql("UPDATE dp_job SET state='ready',attempts=0,next_ms=?,error=NULL WHERE feed=? AND state='dead'",this.now(),feed);}
 async runOne(){const job=await this.claim();if(!job)return {ran:false};
  try{const feed=(await this.sql('SELECT * FROM dp_feed WHERE handle=?',job.feed))[0];const url=Object.hasOwn(this.sources,feed.source_ref)&&this.sources[feed.source_ref];if(!url||feed.restore_session)throw Error('denied');
   const headers={accept:'application/atom+xml'};if(feed.head&&feed.etag)headers['if-none-match']=feed.etag;if(feed.head&&feed.last_modified)headers['if-modified-since']=feed.last_modified;
   this.stats.source_requests++;let response;try{response=await this.fetchSource(url,{headers,redirect:'manual',signal:AbortSignal.timeout(15000)});}catch(e){throw Error(e.name==='TimeoutError'?'timeout':'network');}
   if(response.status===304&&feed.head){let valid=false;const snap=(await this.sql('SELECT body_key FROM dp_snapshot WHERE id=?',feed.head))[0];try{const old=await this.get(snap.body_key);valid='o/'+await hash(old)===snap.body_key;}catch{}if(valid){await this.settle(job);return {ran:true,unchanged:true};}this.stats.source_requests++;response=await this.fetchSource(url,{headers:{accept:'application/atom+xml'},redirect:'manual',signal:AbortSignal.timeout(15000)});}
   if([401,403].includes(response.status)||response.status>=300&&response.status<400)throw Error('denied');if(response.status===429)throw Error('rate-limit');if(response.status!==200)throw Error('network');
   const upstreamEtag=response.headers.get('etag'),upstreamModified=response.headers.get('last-modified');try{response=await this.transformResponse(feed.source_ref,response);}catch{throw Error('parse');}
   const chunks=[];let bytes=0;if(!response.body)throw Error('parse');for await(const b of response.body){bytes+=b.length;if(bytes>2*1024*1024)throw Error('parse');chunks.push(b);}const data=new Uint8Array(bytes);let offset=0;for(const b of chunks){data.set(b,offset);offset+=b.length;}const body=new TextDecoder().decode(data),parsed=parseAtom(body),bodyHash=await hash(body),id=await hash(feed.handle+'|'+bodyHash);
   const changes=[];for(const item of parsed.items){const contentHash=await hash(item.json);const known=await this.sql('SELECT 1 FROM dp_revision WHERE feed=? AND wire_id=? AND content_hash=?',feed.handle,item.id,contentHash);if(!known.length){const key='o/'+contentHash;await this.put(key,item.json);changes.push(['INSERT OR IGNORE INTO dp_item(feed,wire_id,published) VALUES(?,?,?)',feed.handle,item.id,item.published],['INSERT OR IGNORE INTO dp_revision(feed,wire_id,content_hash,object_key) VALUES(?,?,?,?)',feed.handle,item.id,contentHash,key],['INSERT OR IGNORE INTO dp_archive(object_key,sha256) VALUES(?,?)',key,contentHash]);}}
   const existing=await this.sql('SELECT 1 FROM dp_snapshot WHERE id=?',id);if(!existing.length){await this.put('o/'+bodyHash,body);changes.push(['INSERT INTO dp_snapshot(id,feed,body_key,etag,last_modified) VALUES(?,?,?,?,?)',id,feed.handle,'o/'+bodyHash,'"'+bodyHash+'"',parsed.modified],['INSERT OR IGNORE INTO dp_archive(object_key,sha256) VALUES(?,?)','o/'+bodyHash,bodyHash]);}else if(response.status===200){await this.put('o/'+bodyHash,body);}
   if(this.queueTranslations&&(!this.translationSources||this.translationSources.includes(feed.source_ref)))for(const [, , ,contentHash,key] of changes.filter(([sql])=>sql.startsWith('INSERT OR IGNORE INTO dp_revision')))changes.push(["INSERT OR IGNORE INTO dp_translation(content_hash,source_key,state) VALUES(?,?,'ready')",contentHash,key]);
   // All objects exist before DB visibility; stale lease/CAS can never select a new head.
   changes.push(['UPDATE dp_feed SET head=?,generation=generation+1,etag=?,last_modified=? WHERE handle=? AND generation=? AND EXISTS(SELECT 1 FROM dp_job WHERE feed=? AND owner=? AND state=\'running\' AND lease_until>?)',id,upstreamEtag,upstreamModified,feed.handle,feed.generation,feed.handle,job.owner,this.now()]);
   const result=await this.batch(changes);if(result.at(-1).meta.changes!==1)throw Error('stale');await this.settle(job);return {ran:true,entries:parsed.items.length,changed:!existing.length};
  }catch(e){const error=['network','timeout','denied','parse','rate-limit','stale'].includes(e.message)?e.message:'storage';await this.settle(job,error);return {ran:true,failed:error};}
 }
 async read(request){const deny=()=>new Response(null,{status:404,headers:{'cache-control':'no-store'}});const u=new URL(request.url),m=/^\/([a-f0-9]{32})\/([A-Za-z0-9_-]{43})$/.exec(u.pathname);if(!m||u.search||!['GET','HEAD'].includes(request.method))return deny();
  const feed=(await this.sql('SELECT token_hash,head,restore_session FROM dp_feed WHERE handle=?',m[1]))[0];if(!feed||feed.restore_session||await hash(m[2])!==feed.token_hash||!feed.head)return deny();const snap=(await this.sql('SELECT * FROM dp_snapshot WHERE id=?',feed.head))[0];if(!snap)return deny();
  const headers={'content-type':'application/atom+xml; charset=utf-8','cache-control':'no-store','cdn-cache-control':'no-store','cloudflare-cdn-cache-control':'no-store',etag:snap.etag,'referrer-policy':'no-referrer'};if(snap.last_modified)headers['last-modified']=snap.last_modified;
  const inm=request.headers.get('if-none-match'),ims=request.headers.get('if-modified-since');const unchanged=inm?inm.split(',').some(v=>v.trim()==='*'||v.trim().replace(/^W\//,'')===snap.etag):ims&&snap.last_modified&&Date.parse(ims)>=Date.parse(snap.last_modified);
  if(unchanged)return new Response(null,{status:304,headers});if(request.method==='HEAD')return new Response(null,{headers});try{const body=await this.get(snap.body_key);if('o/'+await hash(body)!==snap.body_key)return deny();return new Response(body,{headers});}catch{return deny();}
 }
 async backup(){
  const tables=['dp_feed','dp_item','dp_revision','dp_snapshot'];const results=await this.batch(tables.map(t=>['SELECT * FROM '+t]));const rows={};for(let i=0;i<tables.length;i++){rows[tables[i]]=results[i].results;if(rows[tables[i]].length>100000)throw Error('backup-too-large');}
  // Capabilities/hashes excluded; restore must receive newly approved reader hashes.
  rows.dp_feed=rows.dp_feed.map(({token_hash,...x})=>x);
  const keys=new Set([...rows.dp_revision.map(x=>x.object_key),...rows.dp_snapshot.map(x=>x.body_key)]),objects={};let size=0;
  for(const key of keys){const body=await this.get(key);if('o/'+await hash(body)!==key)throw Error('backup-corrupt');size+=enc.encode(body).length;if(size>16*1024*1024)throw Error('backup-too-large');objects[key]=body;}
  const bundle=JSON.stringify({version:1,rows,objects});if(enc.encode(bundle).length>24*1024*1024)throw Error('backup-too-large');return {bundle,sha256:await hash(bundle),objects:keys.size};
 }
 async restore(bundle,sha256,tokenHashes){
  if(enc.encode(bundle).length>24*1024*1024||await hash(bundle)!==sha256)throw Error('backup-corrupt');const data=JSON.parse(bundle);if(data.version!==1)throw Error('backup-version');
  const columns={dp_feed:['handle','source_ref','token_hash','etag','last_modified','head','generation'],dp_item:['feed','wire_id','published'],dp_revision:['feed','wire_id','content_hash','object_key'],dp_snapshot:['id','feed','body_key','etag','last_modified']};
  for(const t of Object.keys(columns))if((await this.sql('SELECT 1 FROM '+t+' LIMIT 1')).length)throw Error('restore-target-not-empty');
  const keys=new Set([...data.rows.dp_revision.map(x=>x.object_key),...data.rows.dp_snapshot.map(x=>x.body_key)]);
  for(const f of data.rows.dp_feed)if(!sources[f.source_ref]||!/^[a-f0-9]{64}$/.test(tokenHashes[f.handle]||''))throw Error('restore-config');
  for(const key of keys)if(typeof data.objects[key]!=='string'||'o/'+await hash(data.objects[key])!==key)throw Error('backup-corrupt');
  const statements=[];
  for(const t of Object.keys(columns))for(const r of data.rows[t]){const record=t==='dp_feed'?{...r,token_hash:tokenHashes[r.handle]}:r;statements.push(['INSERT INTO '+t+'('+columns[t].join(',')+') VALUES('+columns[t].map(()=>'?').join(',')+')',...columns[t].map(c=>record[c]??null)]);}
  for(const key of keys)statements.push(['INSERT INTO dp_archive(object_key,sha256) VALUES(?,?)',key,key.slice(2)]);
  if(statements.length>5000)throw Error('restore-needs-paged-import');
  // Complete validation precedes all writes. Nothing overwrites an existing DB.
  for(const key of keys){await this.put(key,data.objects[key]);if('o/'+await hash(await this.get(key))!==key)throw Error('restore-object-integrity');}if(statements.length)await this.batch(statements);return {feeds:data.rows.dp_feed.length,items:data.rows.dp_item.length,objects:keys.size};
 }
}
