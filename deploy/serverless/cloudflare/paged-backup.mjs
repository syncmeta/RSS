// Bounded, restartable operations. No cloud/resource/credential initialization.
import {hash} from './pipeline.mjs';
const tables=['dp_feed','dp_item','dp_revision','dp_snapshot'];
const columns={dp_feed:['handle','source_ref','etag','last_modified','head','generation'],dp_item:['feed','wire_id','published'],dp_revision:['feed','wire_id','content_hash','object_key'],dp_snapshot:['id','feed','body_key','etag','last_modified']};
const objectKey=k=>typeof k==='string'&&/^o\/[a-f0-9]{64}$/.test(k);
const bytes=s=>new TextEncoder().encode(s).length;
const sourceRefs=new Set(['codex-public-atom','anthropic-news','anthropic-engineering']);
const recognisedSource=ref=>sourceRefs.has(ref)||typeof ref==='string'&&/^hub-[a-z0-9-]{1,75}$/.test(ref);
const tokenConfig=t=>JSON.stringify(Object.entries(t).sort(([a],[b])=>a.localeCompare(b)));
function objectKeys(table,rows){const keys=[...new Set(table==='dp_revision'?rows.map(x=>x.object_key):table==='dp_snapshot'?rows.map(x=>x.body_key):[])];if(keys.some(k=>!objectKey(k)))throw Error('backup-object');return keys;}
async function state(p,kind,id){const r=(await p.sql('SELECT * FROM dp_'+kind+'_session WHERE id=?',id))[0];if(!r)throw Error('session-not-found');return {...r,c:JSON.parse(r.checkpoint)};}
async function commit(p,kind,s,c,extra=[]){const rs=await p.batch([...extra,['UPDATE dp_'+kind+'_session SET checkpoint=?,epoch=epoch+1 WHERE id=? AND epoch=?',JSON.stringify(c),s.id,s.epoch]]);if(rs.at(-1).meta.changes!==1)throw Error('checkpoint-conflict');return c;}
function validateRoot(root){
 if(root.version!==2||root.kind!=='private-reader-paged-backup'||!Number.isSafeInteger(root.pages)||root.pages<0||!Array.isArray(root.feeds)||root.feeds.length>10000||new Set(root.feeds).size!==root.feeds.length||!root.feeds.every(x=>/^[a-f0-9]{32}$/.test(x))||!Number.isSafeInteger(root.objects)||root.objects<0||root.pages>0&&!objectKey(root.last)||root.pages===0&&root.last!==null)throw Error('backup-root');
 for(const t of tables)if(!Number.isSafeInteger(root.counts?.[t])||root.counts[t]<0)throw Error('backup-counts');
 if(root.counts.dp_feed!==root.feeds.length)throw Error('backup-counts');
}
function validatePage(page,root){
 if(page.version!==2||!tables.includes(page.table)||!Array.isArray(page.rows)||page.rows.length<1||page.rows.length>20||!Number.isSafeInteger(page.seq)||page.seq<0||page.seq>=root.pages||page.seq===0&&page.prev!==null||page.seq>0&&!objectKey(page.prev))throw Error('backup-page');
 for(const r of page.rows){
  if(Object.keys(r).sort().join('|')!==[...columns[page.table]].sort().join('|'))throw Error('backup-columns');
  const feed=page.table==='dp_feed'?r.handle:r.feed;if(!root.feeds.includes(feed))throw Error('backup-feed');
  if(page.table==='dp_feed'&&(!recognisedSource(r.source_ref)||r.head!==null&&!/^[a-f0-9]{64}$/.test(r.head)||!Number.isSafeInteger(r.generation)||r.generation<0))throw Error('backup-feed');
  if(['dp_item','dp_revision'].includes(page.table)&&(typeof r.wire_id!=='string'||!r.wire_id||r.wire_id.length>4096))throw Error('backup-item');
  if(page.table==='dp_item'&&!Number.isFinite(Date.parse(r.published)))throw Error('backup-date');
  if(page.table==='dp_revision'&&(!objectKey(r.object_key)||r.object_key!=='o/'+r.content_hash))throw Error('backup-object');
  if(page.table==='dp_snapshot'&&(!objectKey(r.body_key)||!/^[a-f0-9]{64}$/.test(r.id)))throw Error('backup-snapshot');
 }
}
export async function beginPagedBackup(p,id,{pageRows=20}={}){
 if(!/^[a-zA-Z0-9-]{1,80}$/.test(id)||!Number.isInteger(pageRows)||pageRows<1||pageRows>20)throw Error('backup-config');
 const old=(await p.sql('SELECT id FROM dp_backup_session WHERE id=?',id))[0];if(old)return id;
 const capture=await p.batch([
  ['SELECT '+columns.dp_feed.join(',')+' FROM dp_feed WHERE restore_session IS NULL ORDER BY handle'],
  ["SELECT count(*) AS n FROM dp_feed WHERE restore_session IS NOT NULL"],
  ...tables.slice(1).map(t=>['SELECT COALESCE(MAX(rowid),0) AS high,count(*) AS n FROM '+t])
 ]);
 if(capture[1].results[0].n)throw Error('source-restoring');
 const feeds=capture[0].results;if(feeds.length>10000)throw Error('feed-limit');const frozen={feeds,limits:{},counts:{dp_feed:feeds.length}};
 for(let i=1;i<tables.length;i++){const v=capture[i+1].results[0];frozen.limits[tables[i]]=v.high;frozen.counts[tables[i]]=v.n;}
 const c={phase:'metadata',tableIndex:0,cursor:0,seq:0,last:null,pageRows,frozen,counts:Object.fromEntries(tables.map(t=>[t,0])),pending:null};
 if(bytes(JSON.stringify(c))>1024*1024)throw Error('checkpoint-too-large');
 await p.sql('INSERT INTO dp_backup_session(id,checkpoint) VALUES(?,?)',id,JSON.stringify(c));return id;
}
export async function pagedBackupStep(p,archive,id){
 const s=await state(p,'backup',id),c=s.c;if(c.phase==='sealed')return {done:true,manifestKey:c.manifestKey};
 if(c.pending){const pending=c.pending;
  if(pending.objectCursor<pending.objects.length){const key=pending.objects[pending.objectCursor];let body,fromArchive=false;
   try{body=await p.get(key);}catch(e){if(e.message!=='storage')throw e;const verified=await archive.verify(key);body=verified.text;fromArchive=true;}
   if('o/'+await hash(body)!==key)throw Error('source-object-integrity');if(!fromArchive)await archive.deliver(key,body);pending.objectCursor++;await commit(p,'backup',s,c,[['INSERT OR IGNORE INTO dp_backup_object(session,object_key) VALUES(?,?)',id,key]]);return {done:false,phase:'object'};}
  const page={version:2,seq:c.seq,prev:c.last,table:tables[c.tableIndex],rows:pending.rows};const body=JSON.stringify(page);if(bytes(body)>512*1024)throw Error('page-too-large');const key='o/'+await hash(body);await archive.deliver(key,body);
  c.last=key;c.seq++;c.cursor=pending.through;c.counts[page.table]+=page.rows.length;c.pending=null;await commit(p,'backup',s,c);return {done:false,phase:'page'};
 }
 if(c.tableIndex<tables.length){const table=tables[c.tableIndex];let rows,through;
  if(table==='dp_feed'){rows=c.frozen.feeds.slice(c.cursor,c.cursor+c.pageRows);through=c.cursor+rows.length;}
  else{const found=await p.sql('SELECT rowid AS backup_row,'+columns[table].join(',')+' FROM '+table+' WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?',c.cursor,c.frozen.limits[table],c.pageRows);through=found.at(-1)?.backup_row??c.cursor;rows=found.map(({backup_row,...r})=>r);}
  if(!rows.length){if(c.counts[table]!==c.frozen.counts[table])throw Error('source-history-changed');c.tableIndex++;c.cursor=0;await commit(p,'backup',s,c);return {done:false,phase:'next-table'};}
  const keys=objectKeys(table,rows);let known=[];if(keys.length)known=await p.sql('SELECT object_key FROM dp_backup_object WHERE session=? AND object_key IN ('+keys.map(()=>'?').join(',')+')',id,...keys);
  const seen=new Set(known.map(x=>x.object_key));c.pending={rows,through,objects:keys.filter(k=>!seen.has(k)),objectCursor:0};await commit(p,'backup',s,c);return {done:false,phase:'prepare-page'};
 }
 const objects=(await p.sql('SELECT count(*) AS n FROM dp_backup_object WHERE session=?',id))[0].n;
 const root={version:2,kind:'private-reader-paged-backup',pages:c.seq,last:c.last,counts:c.counts,objects,feeds:c.frozen.feeds.map(x=>x.handle)};validateRoot(root);const body=JSON.stringify(root),key='o/'+await hash(body);await archive.deliver(key,body);
 c.phase='sealed';c.manifestKey=key;await commit(p,'backup',s,c,[['INSERT OR IGNORE INTO dp_backup(manifest_key,sha256,created_ms) VALUES(?,?,?)',key,key.slice(2),p.now()]]);return {done:true,manifestKey:key};
}
export async function beginPagedRestore(p,archive,manifestKey,tokenHashes){
 if(!objectKey(manifestKey))throw Error('backup-root');const id=manifestKey.slice(2),fingerprint=await hash(tokenConfig(tokenHashes));
 const previous=(await p.sql('SELECT * FROM dp_restore_session WHERE id=?',id))[0];if(previous){if(JSON.parse(previous.checkpoint).tokenFingerprint!==fingerprint)throw Error('restore-config-changed');return id;}
 const {text}=await archive.verify(manifestKey);const root=JSON.parse(text);validateRoot(root);
 if(Object.keys(tokenHashes).length!==root.feeds.length||!root.feeds.every(h=>/^[a-f0-9]{64}$/.test(tokenHashes[h]||'')))throw Error('restore-reader-config');
 const c={phase:'verify',root,tokenFingerprint:fingerprint,nextKey:root.last,remaining:root.pages,counts:Object.fromEntries(tables.map(t=>[t,0])),applySeq:0,pending:null};
 const primary=[...tables,'dp_job','dp_archive','dp_backup'];const empty=primary.map(t=>'NOT EXISTS(SELECT 1 FROM '+t+')').join(' AND ');
 const created=await p.sql('INSERT INTO dp_restore_session(id,checkpoint) SELECT ?,? WHERE '+empty+' AND NOT EXISTS(SELECT 1 FROM dp_restore_session) RETURNING id',id,JSON.stringify(c));
 if(!created.length)throw Error('restore-target-not-empty');return id;
}
export async function pagedRestoreStep(p,archive,id,tokenHashes){
 const s=await state(p,'restore',id),c=s.c;if(await hash(tokenConfig(tokenHashes))!==c.tokenFingerprint)throw Error('restore-config-changed');if(c.phase==='complete')return {done:true};
 if(c.phase==='verify'){
  if(c.remaining===0){if(c.nextKey!==null||tables.some(t=>c.counts[t]!==c.root.counts[t]))throw Error('backup-counts');c.phase='apply';await commit(p,'restore',s,c);return {done:false,phase:'verified-pages'};}
  const key=c.nextKey,{text}=await archive.verify(key);if(bytes(text)>512*1024)throw Error('page-too-large');const page=JSON.parse(text);validatePage(page,c.root);if(page.seq!==c.remaining-1)throw Error('backup-chain');
  c.counts[page.table]+=page.rows.length;c.remaining--;c.nextKey=page.prev;await commit(p,'restore',s,c,[['INSERT INTO dp_restore_page(session,seq,page_key,payload) VALUES(?,?,?,?)',id,page.seq,key,text]]);return {done:false,phase:'verify-page'};
 }
 if(c.pending){const pending=c.pending;
  if(pending.objectCursor<pending.objects.length){const key=pending.objects[pending.objectCursor],{text}=await archive.verify(key);await p.put(key,text);if('o/'+await hash(await p.get(key))!==key)throw Error('restore-object-integrity');pending.objectCursor++;await commit(p,'restore',s,c,[['INSERT OR IGNORE INTO dp_restore_object(session,object_key) VALUES(?,?)',id,key]]);return {done:false,phase:'restore-object'};}
  const page=pending.page,statements=[];
  for(const r of page.rows){
   if(page.table==='dp_feed')statements.push(['INSERT INTO dp_feed(handle,source_ref,token_hash,restore_session) VALUES(?,?,?,?)',r.handle,r.source_ref,tokenHashes[r.handle],id],['INSERT INTO dp_restore_head(session,handle,head,etag,last_modified,generation) VALUES(?,?,?,?,?,?)',id,r.handle,r.head,r.etag,r.last_modified,r.generation]);
   else{const names=columns[page.table];statements.push(['INSERT INTO '+page.table+'('+names.join(',')+') VALUES('+names.map(()=>'?').join(',')+')',...names.map(k=>r[k])]);}
  }
  c.applySeq++;c.pending=null;await commit(p,'restore',s,c,statements);return {done:false,phase:'apply-page'};
 }
 if(c.applySeq<c.root.pages){const record=(await p.sql('SELECT payload FROM dp_restore_page WHERE session=? AND seq=?',id,c.applySeq))[0];if(!record)throw Error('restore-missing-page');const page=JSON.parse(record.payload),keys=objectKeys(page.table,page.rows);let known=[];
  if(keys.length)known=await p.sql('SELECT object_key FROM dp_restore_object WHERE session=? AND object_key IN ('+keys.map(()=>'?').join(',')+')',id,...keys);
  const seen=new Set(known.map(x=>x.object_key));c.pending={page,objects:keys.filter(k=>!seen.has(k)),objectCursor:0};await commit(p,'restore',s,c);return {done:false,phase:'prepare-import'};
 }
 const counts=await p.batch([...tables.map(t=>['SELECT count(*) AS n FROM '+t]),['SELECT count(*) AS n FROM dp_restore_object WHERE session=?',id],["SELECT count(*) AS n FROM dp_restore_head h WHERE h.session=? AND h.head IS NOT NULL AND NOT EXISTS(SELECT 1 FROM dp_snapshot s WHERE s.id=h.head AND s.feed=h.handle)",id]]);
 if(tables.some((t,i)=>counts[i].results[0].n!==c.root.counts[t])||counts[4].results[0].n!==c.root.objects||counts[5].results[0].n)throw Error('restore-final-integrity');
 c.phase='complete';await commit(p,'restore',s,c,[[
  'UPDATE dp_feed SET head=(SELECT head FROM dp_restore_head WHERE session=? AND handle=dp_feed.handle),etag=(SELECT etag FROM dp_restore_head WHERE session=? AND handle=dp_feed.handle),last_modified=(SELECT last_modified FROM dp_restore_head WHERE session=? AND handle=dp_feed.handle),generation=(SELECT generation FROM dp_restore_head WHERE session=? AND handle=dp_feed.handle),restore_session=NULL WHERE restore_session=?',id,id,id,id,id
 ]]);return {done:true};
}
