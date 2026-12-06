import test from 'node:test';import assert from 'node:assert/strict';import COS from 'cos-nodejs-sdk-v5';import {CosArchive,sign} from './cos-archive.mjs';import {hash} from './pipeline.mjs';import {mockCos} from './mock-cos.mjs';
const credentials={id:'synthetic-id',key:'synthetic-key-no-permissions',token:'synthetic-session',expires:2000001000};
test('COS V5 signer matches official SDK and binds method/path/headers',async()=>{
 const headers={host:'synthetic-1250000000.cos.ap-guangzhou.myqcloud.com','content-md5':'synthetic-md5','x-cos-security-token':credentials.token};
 const input={method:'PUT',path:'/0123456789abcdef/o/'+'a'.repeat(64),headers,credentials,nowSeconds:2000000000};const actual=await sign(input);
 const expected=COS.getAuthorization({SecretId:credentials.id,SecretKey:credentials.key,Method:input.method,Pathname:input.path,Headers:headers,KeyTime:'2000000000;2000000120'});assert.equal(actual,expected);
 assert.notEqual(actual,await sign({...input,method:'GET'}));assert.notEqual(actual,await sign({...input,path:input.path+'x'}));await assert.rejects(sign({...input,credentials:{...credentials,expires:2000000001}}),/expiry/);
});
test('timeout after commit, duplicate/concurrent delivery, denial and readback corruption',async()=>{
 const m=mockCos(),body='Synthetic archive original and translated content',key='o/'+await hash(body);m.setLoseAck(true);await assert.rejects(m.archive.deliver(key,body),/retry/);assert.equal(m.counts.accepted,1);assert.equal((await m.archive.deliver(key,body)).verified,true);assert.equal(m.counts.accepted,1);
 const restored=await m.archive.verify(key);assert.equal(restored.text,body);
 const parallel=mockCos();const results=await Promise.all([parallel.archive.deliver(key,body),parallel.archive.deliver(key,body)]);assert.ok(results.every(x=>x.verified));assert.equal(parallel.counts.accepted,1);assert.equal(parallel.store.size,1);
 await assert.rejects(m.archive.deliver('../outside',body),/integrity|archive-key/);assert.throws(()=>new CosArchive({...m.config,privateBucketVerified:false}),/unverified/);assert.throws(()=>new CosArchive({...m.config,versioningDisabledVerified:false}),/unverified/);
 m.setDeny(true);await assert.rejects(m.archive.deliver(key,body),/denied/);m.setDeny(false);m.setCorrupt(true);await assert.rejects(m.archive.verify(key),/integrity/);m.setCorrupt(false);
 const captured=m.capture[0];m.setClock(2000000121000);assert.equal((await m.fetchImpl(captured.url,captured.options)).status,403);
});
