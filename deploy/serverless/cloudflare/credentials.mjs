import {hash} from './pipeline.mjs';
import {CosArchive} from './cos-archive.mjs';

export function prefixPolicy({appid,bucket,prefix,publishFeeds=false}) {
 if(!/^\d{5,}$/.test(appid)||!new RegExp('^[a-z0-9-]+-'+appid+'$').test(bucket)||!/^[a-z0-9]{16}\/$/.test(prefix))throw Error('scope-config');
 const resource='qcs::cos:ap-guangzhou:uid/'+appid+':'+bucket+'/';
 const statement=[{effect:'allow',action:['cos:PutObject','cos:HeadObject','cos:GetObject'],resource:[resource+prefix+'o/*']}];
 if(publishFeeds) statement.push({effect:'allow',action:['cos:PutObject','cos:GetObject'],resource:[resource+'feeds/*']});
 return {version:'2.0',statement};
}

export async function archiveClient(env,{fetchImpl=fetch,now=()=>Date.now()}={}) {
 const policy=prefixPolicy({appid:env.COS_APPID,bucket:env.COS_BUCKET,prefix:env.COS_PREFIX,publishFeeds:env.COS_PUBLISH_ENABLED==='yes'});
 const digest=await hash(JSON.stringify(policy));
 if(env.COS_SCOPE_SHA256!==digest||env.COS_PRIVATE_VERIFIED!=='yes'||env.COS_VERSIONING_DISABLED_VERIFIED!=='yes'||env.COS_PERSISTENT_AUTH_APPROVED!=='yes')throw Error('archive-not-authorized');
 if(!['A','B'].includes(env.COS_ACTIVE_SLOT))throw Error('archive-key-slot');
 // One atomic secret JSON per slot; no ID/key pair assembled from partial writes.
 let credential;
 try{credential=JSON.parse(env['ARCHIVE_KEY_'+env.COS_ACTIVE_SLOT]);}catch{throw Error('archive-key-missing');}
 if(credential.kind!=='scoped-cam-key'||credential.principalClass!=='dedicated-subuser'||credential.scopeSha256!==digest||!/^[-_A-Za-z0-9]{3,128}$/.test(credential.id)||typeof credential.key!=='string'||credential.key.length<8||credential.key.length>256||credential.token)throw Error('archive-key-scope');
 // A credential receipt is a deployment gate, not IAM enforcement. The exact
 // effective Tencent policies must be verified before these bindings are approved.
 return new CosArchive({bucket:env.COS_BUCKET,prefix:env.COS_PREFIX,region:'ap-guangzhou',privateBucketVerified:true,versioningDisabledVerified:true,credentialMode:'scoped-cam-key',scopedKeyVerified:true,credentials:async()=>credential,fetchImpl,now});
}
