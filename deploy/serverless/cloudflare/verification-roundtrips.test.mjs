import test from 'node:test';import assert from 'node:assert/strict';import {writeFile} from 'node:fs/promises';
import {mockCos} from './mock-cos.mjs';import {hash} from './pipeline.mjs';
test('fresh PUT may save HEAD but all paths retain full SHA256 GET',async()=>{
 const rows=[];for(const payloadBytes of [4096,32768,262144]){
  const body='s'.repeat(payloadBytes),key='o/'+await hash(body),strict=mockCos(),fast=mockCos();await strict.archive.deliver(key,body);await fast.archive.deliver(key,body,{fresh:true});
  assert.deepEqual(strict.archive.calls,{HEAD:1,GET:1,PUT:1});assert.deepEqual(fast.archive.calls,{HEAD:0,GET:1,PUT:1});
  const replay=mockCos();replay.setLoseAck(true);await assert.rejects(replay.archive.deliver(key,body,{fresh:true}),/retry/);await replay.archive.deliver(key,body);assert.equal(replay.counts.accepted,1);assert.deepEqual(replay.archive.calls,{HEAD:1,GET:1,PUT:1});
  const duplicate=await fast.archive.deliver(key,body,{fresh:true});assert.equal(duplicate.duplicate,true);assert.equal(fast.counts.accepted,1);
  rows.push({payload_bytes:payloadBytes,strict_new_roundtrips:3,optional_fresh_new_roundtrips:2,verification_downstream_bytes:payloadBytes,restore_full_get_roundtrips:1,uncertain_retry_head_plus_full_get_roundtrips:2,full_sha256_get_on_all_successes:true});
 }
 const receipt={context:'offline-mock-COS-counts-not-network-latency',real_cos_requests:0,first_real_sample_requires_full_get_sha256:true,default_policy_unchanged:'HEAD-PUT-full-GET',optional_fresh_mode_not_enabled_in_outbox:true,rows};if(process.env.VERIFICATION_RECEIPT_PATH)await writeFile(process.env.VERIFICATION_RECEIPT_PATH,JSON.stringify(receipt,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(receipt));
});
