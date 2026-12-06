import {readFile,writeFile,mkdir} from 'node:fs/promises';import {pathToFileURL,fileURLToPath} from 'node:url';import {resolve} from 'node:path';
import {prefixPolicy} from './credentials.mjs';import {hash} from './pipeline.mjs';
export async function renderConfigs(d,{activate=false}={}){
 const allowed=new Set(['account_id','database_id','database_name','staging_bucket','worker_prefix','cos_appid','cos_bucket','cos_prefix','verified_dedicated_scope','verified_private_bucket','verified_versioning_disabled','activation_approval_ref']);
 if(Object.keys(d).some(k=>!allowed.has(k))||!/^[a-f0-9]{32}$/.test(d.account_id)||!/^[a-f0-9-]{36}$/.test(d.database_id)||/^00000000-/.test(d.database_id)||!d.database_name||!d.staging_bucket||!/^[a-z][a-z0-9-]{2,40}$/.test(d.worker_prefix))throw Error('deployment-descriptor');
 if(activate&&(!d.activation_approval_ref||!d.verified_dedicated_scope||!d.verified_private_bucket||!d.verified_versioning_disabled))throw Error('persistent-activation-not-approved');
 const policy=prefixPolicy({appid:d.cos_appid,bucket:d.cos_bucket,prefix:d.cos_prefix}),scope=await hash(JSON.stringify(policy));
 const template=JSON.parse(await readFile(new URL('./wrangler.scheduler.jsonc',import.meta.url),'utf8')),configs={};
 for(const role of ['fetch','archive','backup']){
  const c=structuredClone(template);c.name=d.worker_prefix+'-'+role;c.main=fileURLToPath(new URL('./scheduler.mjs',import.meta.url));c.account_id=d.account_id;
  c.vars={...c.vars,TASK_ROLE:role,SCHEDULE_ENABLED:activate?'yes':'no',DAILY_JOB_LIMIT:role==='fetch'?'426':role==='archive'?'1200':'1440',COS_APPID:d.cos_appid,COS_BUCKET:d.cos_bucket,COS_PREFIX:d.cos_prefix,COS_SCOPE_SHA256:scope,COS_PERSISTENT_AUTH_APPROVED:activate?'yes':'no',COS_PRIVATE_VERIFIED:d.verified_private_bucket?'yes':'no',COS_VERSIONING_DISABLED_VERIFIED:d.verified_versioning_disabled?'yes':'no'};
  c.d1_databases=[{binding:'STATE',database_name:d.database_name,database_id:d.database_id,remote:false}];c.r2_buckets=[{binding:'ATOMS',bucket_name:d.staging_bucket,remote:false}];
  c.triggers.crons=activate?['* * * * *']:[];configs[role]=c;
 }
 return {configs,policy};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const input=process.argv[2],directory=resolve(process.argv[3]||'');if(!input||!process.argv[3])throw Error('private-input-and-output-required');
 const repo=resolve(fileURLToPath(new URL('../',import.meta.url)));if(directory===repo||directory.startsWith(repo+'/'))throw Error('output-outside-repository-required');
 const d=JSON.parse(await readFile(input,'utf8')),result=await renderConfigs(d,{activate:process.argv.includes('--activate')});await mkdir(directory,{recursive:true,mode:0o700});
 for(const [role,config] of Object.entries(result.configs))await writeFile(directory+'/'+role+'.json',JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});
 await writeFile(directory+'/prefix-policy.json',JSON.stringify(result.policy,null,2)+'\n',{mode:0o600,flag:'wx'});
 console.log(JSON.stringify({configs:3,secrets_written:0,schedules_enabled:process.argv.includes('--activate'),cloud_changes:0}));
}
