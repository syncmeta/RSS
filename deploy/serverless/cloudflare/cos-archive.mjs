// Offline candidate, not configured for any real bucket. Requires nodejs_compat
// when eventually bundled into Workers. No ChatGPT/session credential is used.
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {hash} from './pipeline.mjs';
const enc=new TextEncoder(),hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
const urlEncode=s=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
async function sha1(s){return hex(await crypto.subtle.digest('SHA-1',enc.encode(s)));}
async function hmac(k,s){const key=await crypto.subtle.importKey('raw',enc.encode(k),{name:'HMAC',hash:'SHA-1'},false,['sign']);return hex(await crypto.subtle.sign('HMAC',key,enc.encode(s)));}
export async function sign({method,path,headers,credentials,nowSeconds,expires=120}){
 const scopedKey=credentials.kind==='scoped-cam-key';
 if(!Number.isInteger(expires)||expires<1||expires>300||!scopedKey&&(!Number.isFinite(credentials.expires)||credentials.expires<=nowSeconds+expires))throw Error('credential-expiry');
 const time=nowSeconds+';'+(nowSeconds+expires),keys=Object.keys(headers).map(k=>k.toLowerCase()).sort();
 const normalized=Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),String(v)]));
 const canonical=keys.map(k=>urlEncode(k).toLowerCase()+'='+urlEncode(normalized[k])).join('&');
 const httpString=method.toLowerCase()+'\n'+path+'\n\n'+canonical+'\n';
 const stringToSign='sha1\n'+time+'\n'+await sha1(httpString)+'\n';
 return 'q-sign-algorithm=sha1&q-ak='+credentials.id+'&q-sign-time='+time+'&q-key-time='+time+'&q-header-list='+keys.join(';')+'&q-url-param-list=&q-signature='+await hmac(await hmac(credentials.key,time),stringToSign);
}
function retry(phase,status) {
 return Object.assign(Error('retry'),{phase,status});
}

// Include retryable rows left dead by older deployments. Denied or corrupt
// objects still require intervention.
const readyForArchive="a.state IN ('ready','dead') AND (a.state='ready' OR a.error='retry') AND a.next_ms<=?";
const expiredArchiveLease="a.state='running' AND a.lease_until<=?";

export async function archiveWorkDue(pipeline, now) {
 const [work]=await pipeline.sql(`SELECT 1 FROM dp_archive a
  WHERE (${readyForArchive}) OR (${expiredArchiveLease}) LIMIT 1`,now,now);
 return Boolean(work);
}

export class CosArchive {
 constructor({bucket,prefix,region,privateBucketVerified=false,versioningDisabledVerified=false,credentialMode='temporary',scopedKeyVerified=false,credentials,fetchImpl,now=()=>Date.now()}){
  if(!/^[a-z0-9-]+-\d{5,}$/.test(bucket)||region!=='ap-guangzhou'||!/^[a-z0-9]{16}\/$/.test(prefix)||!privateBucketVerified||!versioningDisabledVerified||!credentials||!fetchImpl)throw Error('unverified-archive-config');
  if(!['temporary','scoped-cam-key'].includes(credentialMode)||credentialMode==='scoped-cam-key'&&!scopedKeyVerified)throw Error('unverified-credential-scope');
  Object.assign(this,{host:bucket+'.cos.'+region+'.myqcloud.com',prefix,credentialMode,credentials,fetchImpl,now});this.calls={HEAD:0,GET:0,PUT:0};
 }
 async request(method,key,body,{timeoutMs}={}){
  if(!/^o\/[a-f0-9]{64}$/.test(key))throw Error('archive-key');
  const headers={};
  if(method==='PUT'){headers['content-type']='application/octet-stream';headers['content-md5']=createHash('md5').update(body).digest('base64');headers['cache-control']='no-store';headers['x-cos-storage-class']='STANDARD';headers['x-cos-forbid-overwrite']='true';headers['x-cos-meta-sha256']=key.slice(2);}
  return this.#objectRequest(method,'/'+this.prefix+key,headers,body,timeoutMs);
 }
 async #objectRequest(method,path,options,body,timeoutMs=10000){
  const headers={host:this.host,...options},credentials=await this.credentials();
  if(this.credentialMode==='temporary'){if(!credentials.token||credentials.kind==='scoped-cam-key')throw Error('temporary-credentials-required');headers['x-cos-security-token']=credentials.token;}
  else if(credentials.kind!=='scoped-cam-key'||credentials.token)throw Error('scoped-credentials-required');
  headers.authorization=await sign({method,path,headers,credentials,nowSeconds:Math.floor(this.now()/1000)});
  this.calls[method]++;
  const fetchObject=this.fetchImpl;
  try {
   return await fetchObject('https://'+this.host+path,{method,headers,body:method==='PUT'?body:undefined,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});
  } catch {
   throw retry('cos-'+method.toLowerCase()+'-network');
  }
 }
 async publishFeed(capability, body,{maxBytes=2*1024*1024,timeoutMs}={}){
  const utf8=enc.encode(body);
  if(!/^[a-f0-9]{64}$/.test(capability)||utf8.length>maxBytes)throw Error('publication-input');
  const compressed=gzipSync(utf8,{level:1});
  const path='/feeds/'+capability+'.atom';
  const put=await this.#objectRequest('PUT',path,{
   'content-type':'application/atom+xml; charset=utf-8',
   'content-encoding':'gzip',
   'content-md5':createHash('md5').update(compressed).digest('base64'),
   'cache-control':'private, max-age=0, must-revalidate',
  },compressed,timeoutMs);
  if(!put.ok)throw Object.assign(Error('publication-write'),{phase:'cos-feed-put',status:put.status});
  const read=await this.#objectRequest('GET',path,{},undefined,timeoutMs);
  if(!read.ok)throw Object.assign(Error('publication-readback'),{phase:'cos-feed-get',status:read.status});
  const bytes=new Uint8Array(await read.arrayBuffer());
  // Fetch implementations may already have decoded the compressed response.
  const matches=bytes[0]===31&&bytes[1]===139 ? compressed.equals(bytes) : new TextDecoder().decode(bytes)===body;
  if(!matches)throw Error('publication-readback');
 }
 async publishMedia(key,body,mime,checksum){
  if(!/^feeds\/media\/[a-f0-9]{64}\.[a-z]{3,4}$/.test(key)||!/^image\/(?:jpeg|png|gif|webp|avif|x-icon|bmp|tiff)$/.test(mime))
   throw Error('media-format');
  const transport=createHash('md5').update(body);
  const md5=transport.copy().digest('hex');
  const result=await this.#objectRequest('PUT','/'+key,{
   'content-type':mime,'content-md5':transport.digest('base64'),
   'content-disposition':'inline','cache-control':'public, max-age=31536000, immutable',
   'x-cos-acl':'public-read','x-cos-meta-sha256':checksum,
  },body,30000);
  if(!result.ok||result.headers.get('etag')?.replaceAll('"','')!==md5)throw Error('media-write');
 }
 async verify(key,{maxBytes=2*1024*1024,timeoutMs}={}){const r=await this.request('GET',key,undefined,{timeoutMs});if(r.status===401||r.status===403)throw Error('denied');if(r.status!==200)throw retry('cos-get',r.status);let bytes=0;const chunks=[];for await(const c of r.body){bytes+=c.length;if(bytes>maxBytes)throw Error('integrity');chunks.push(c);}const b=new Uint8Array(bytes);let offset=0;for(const c of chunks){b.set(c,offset);offset+=c.length;}const text=new TextDecoder().decode(b);if('o/'+await hash(text)!==key)throw Error('integrity');return {text,version:r.headers.get('x-cos-version-id')||null};}
 async deliver(key,body,{fresh=false,maxBytes=2*1024*1024,timeoutMs}={}){
  if('o/'+await hash(body)!==key||enc.encode(body).length>maxBytes)throw Error('integrity');
  if(!fresh){let head;try{head=await this.request('HEAD',key,undefined,{timeoutMs});}catch{throw retry('cos-head-network');}
   if(head.status===401||head.status===403)throw Error('denied');
   if(head.status===200){if(head.headers.get('x-cos-meta-sha256')!==key.slice(2))throw Error('integrity');const verified=await this.verify(key,{maxBytes,timeoutMs});return {verified:true,duplicate:true,version:verified.version};}
   if(head.status!==404)throw retry('cos-head',head.status);}
  let r;try{r=await this.request('PUT',key,body,{timeoutMs});}catch{throw retry('cos-put-network');}
  if(r.status===401||r.status===403)throw Error('denied');if(![200,201,204,409].includes(r.status))throw retry('cos-put',r.status);const verified=await this.verify(key,{maxBytes,timeoutMs});return {verified:true,duplicate:r.status===409,version:verified.version};
 }
}
export class ArchiveOutbox {
 constructor(pipeline,archive){this.p=pipeline;this.archive=archive;}
 async drainOne(objectKey=null){
  const now=this.p.now(),owner=crypto.randomUUID();
  await this.p.sql(`UPDATE dp_archive AS a SET state='ready',owner=NULL,lease_until=NULL,error='retry'
    WHERE ${expiredArchiveLease}`,now);
  const next = objectKey===null ? `COALESCE(
    (SELECT a.object_key FROM dp_feed f JOIN dp_snapshot s ON s.id=f.head AND s.feed=f.handle
      JOIN dp_archive a ON a.object_key=s.body_key WHERE f.enabled=1 AND ${readyForArchive}
      ORDER BY a.attempts>=5,a.next_ms,a.object_key LIMIT 1),
    (SELECT a.object_key FROM dp_archive a WHERE ${readyForArchive} ORDER BY a.next_ms,a.object_key LIMIT 1)
  )` : '?';
  const args = objectKey===null ? [now,now] : [objectKey];
  const [row]=await this.p.sql(`UPDATE dp_archive AS a
    SET state='running',owner=?,lease_until=?,attempts=attempts+1
    WHERE object_key=${next} AND ${readyForArchive} RETURNING *`,owner,now+60000,...args,now);
  if(!row)return {ran:false};
  try {
   const body=await this.p.get(row.object_key);
   if(await hash(body)!==row.sha256)throw Error('integrity');
   const result=await this.archive.deliver(row.object_key,body,{maxBytes:3*1024*1024});
   await this.p.sql("UPDATE dp_archive SET state='done',owner=NULL,lease_until=NULL,version=?,error=NULL WHERE object_key=? AND owner=?",result.version,row.object_key,owner);
   return {ran:true,verified:true};
  }
  catch(e){
   const error=['denied','integrity'].includes(e.message)?e.message:'retry';
   const delay=Math.min(60,2**Math.min(6,row.attempts-1))*60000;
   await this.p.sql("UPDATE dp_archive SET state=?,owner=NULL,lease_until=NULL,next_ms=?,error=? WHERE object_key=? AND owner=?",
    error==='retry'?'ready':'dead',now+delay,error,row.object_key,owner);
   return {ran:true,error,...(e.phase?{phase:e.phase,status:e.status??null}:{})};
  }
 }
}
