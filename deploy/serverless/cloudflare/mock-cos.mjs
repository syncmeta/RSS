import {createHash} from 'node:crypto';
import COS from 'cos-nodejs-sdk-v5';import {CosArchive,sign} from './cos-archive.mjs';import {hash} from './pipeline.mjs';
// Explicitly synthetic credentials, no cloud permissions, never sent off-host.
const credentials={id:'synthetic-id',key:'synthetic-key-no-permissions',token:'synthetic-session',expires:2000001000};
export function mockCos({credentialsList=[credentials]}={}){let clock=2000000000000,loseAck=false,deny=false,corrupt=false;const store=new Map(),counts={accepted:0,signatureChecks:0},capture=[];
 const fetchImpl=async(url,options)=>{capture.push({url,options});const u=new URL(url),h={...options.headers};const authorization=h.authorization;delete h.authorization;const time=new URLSearchParams(authorization||'').get('q-key-time');
  const credential=credentialsList.find(c=>c.id===new URLSearchParams(authorization||'').get('q-ak'));if(!credential)return new Response(null,{status:403});
  const expected=COS.getAuthorization({SecretId:credential.id,SecretKey:credential.key,Method:options.method,Pathname:u.pathname,Headers:h,KeyTime:time});counts.signatureChecks++;
  if(deny||!authorization||expected!==authorization||h['x-cos-security-token']!==credential.token||!time||Number(time.split(';')[1])*1000<clock)return new Response(null,{status:403});
  await Promise.resolve();const item=store.get(u.pathname);
  if(options.method==='HEAD')return new Response(null,{status:item?200:404,headers:item?{'x-cos-meta-sha256':item.hash}:{}});
  if(options.method==='GET')return new Response(item?(corrupt?'damaged':item.body):null,{status:item?200:404});
  if(options.method==='PUT'){
   if(item)return new Response(null,{status:409});if(h['content-md5']!==createHash('md5').update(options.body).digest('base64')||h['x-cos-forbid-overwrite']!=='true')return new Response(null,{status:400});
   store.set(u.pathname,{body:options.body,hash:h['x-cos-meta-sha256']});counts.accepted++;if(loseAck){loseAck=false;throw Error('synthetic-ack-loss');}return new Response(null,{status:200});
  }return new Response(null,{status:405});
 };
 const config={bucket:'synthetic-1250000000',prefix:'0123456789abcdef/',region:'ap-guangzhou',privateBucketVerified:true,versioningDisabledVerified:true,credentialMode:credentialsList[0].kind==='scoped-cam-key'?'scoped-cam-key':'temporary',scopedKeyVerified:credentialsList[0].kind==='scoped-cam-key',credentials:async()=>credentialsList[0],fetchImpl,now:()=>clock};
 return {archive:new CosArchive(config),config,counts,store,capture,fetchImpl,setClock:v=>clock=v,setLoseAck:v=>loseAck=v,setDeny:v=>deny=v,setCorrupt:v=>corrupt=v};
}
