import {hash} from './pipeline.mjs';
const size=s=>new TextEncoder().encode(s).length;
export async function backupToCos(pipeline,archive){
 const backup=await pipeline.backup(),chunks=[];
 // Split on Unicode scalar boundaries; every chunk remains below COS writer cap.
 for(let i=0;i<backup.bundle.length;){let end=Math.min(i+262144,backup.bundle.length);const c=backup.bundle.charCodeAt(end-1);if(c>=0xd800&&c<=0xdbff)end--;const body=backup.bundle.slice(i,end),sha256=await hash(body),key='o/'+sha256;await archive.deliver(key,body);chunks.push({key,sha256});i=end;}
 const manifest=JSON.stringify({version:1,kind:'private-reader-portable-backup',bundle_sha256:backup.sha256,bytes:size(backup.bundle),chunks});const sha256=await hash(manifest),key='o/'+sha256;await archive.deliver(key,manifest);
 await pipeline.sql('INSERT OR IGNORE INTO dp_backup(manifest_key,sha256,created_ms) VALUES(?,?,?)',key,sha256,pipeline.now());
 return {key,sha256,chunks:chunks.length,objects:backup.objects};
}
export async function restoreFromCos(pipeline,archive,manifestKey,tokenHashes){
 const {text}=await archive.verify(manifestKey),manifest=JSON.parse(text);if(manifest.version!==1||manifest.kind!=='private-reader-portable-backup'||!Array.isArray(manifest.chunks)||manifest.chunks.length>128||manifest.bytes>24*1024*1024)throw Error('backup-manifest');
 const parts=[];let bytes=0;for(const chunk of manifest.chunks){if(chunk.key!=='o/'+chunk.sha256)throw Error('backup-manifest');const {text:part}=await archive.verify(chunk.key);bytes+=size(part);if(bytes>24*1024*1024)throw Error('backup-too-large');parts.push(part);}
 const bundle=parts.join('');if(bytes!==manifest.bytes||await hash(bundle)!==manifest.bundle_sha256)throw Error('backup-corrupt');return pipeline.restore(bundle,manifest.bundle_sha256,tokenHashes);
}
