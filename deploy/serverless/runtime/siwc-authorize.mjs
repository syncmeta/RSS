// Run on the computer that opens the authorization URL. No token is printed.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import * as http from 'node:http';
import * as tls from 'node:tls';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const redirect = 'http://127.0.0.1:1455/auth/callback';
const planScopes = ['offline_access','resource.invoke','chatgpt.tokens.use.direct'];
const requiredScopes = ['openid','profile','email',...planScopes];
const dynamicClient = 'dynamic_agent_client';

// An SSH command shell may lack the cloud runtime's login environment.
if (existsSync('/run/codex-ssh/host_key.pub') &&
    typeof http.setGlobalProxyFromEnv==='function' && typeof tls.setDefaultCACertificates==='function') {
  tls.setDefaultCACertificates([...tls.getCACertificates('default'),...tls.getCACertificates('system')]);
  const httpsProxy=process.env.HTTPS_PROXY ?? process.env.https_proxy ?? 'http://proxy:8080';
  http.setGlobalProxyFromEnv({
    HTTPS_PROXY:httpsProxy,
    HTTP_PROXY:process.env.HTTP_PROXY ?? process.env.http_proxy ?? httpsProxy,
    NO_PROXY:process.env.NO_PROXY ?? process.env.no_proxy ?? 'localhost,127.0.0.1',
  });
}

function random() {return randomBytes(32).toString('base64url');}
function decode(value) {return JSON.parse(Buffer.from(value,'base64url'));}

async function downloadJson(url, settings = {}) {
  const response = await fetch(url,{...settings,redirect:'error',signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw Error('OpenAI authorization request rejected (HTTP '+response.status+')');
  return response.json();
}

async function validateIdentity(idToken, expectedClient, nonce) {
  const [header,payload,signature,unused] = idToken?.split('.') ?? [];
  if (!header || !payload || !signature || unused) throw Error('invalid ID token');
  const {alg,kid} = decode(header);
  if (alg !== 'RS256' || !kid) throw Error('unexpected ID token algorithm');
  const discovery = await downloadJson(issuer+'/.well-known/openid-configuration');
  const jwks = new URL(discovery.jwks_uri);
  if (jwks.origin!==issuer) throw Error('unexpected key issuer');
  const keys = await downloadJson(jwks);
  const publicKey = keys.keys.find(key=>key.kid===kid && key.kty==='RSA');
  if (!publicKey || !verify('RSA-SHA256',Buffer.from(header+'.'+payload),
    createPublicKey({key:publicKey,format:'jwk'}),Buffer.from(signature,'base64url'))) {
    throw Error('ID token signature did not verify');
  }
  const claims = decode(payload);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss!==discovery.issuer || !audiences.includes(expectedClient) ||
      (audiences.length>1 && claims.azp!==expectedClient) || claims.nonce!==nonce ||
      !Number.isFinite(claims.exp) || claims.exp*1000<=Date.now() || !claims.sub) {
    throw Error('ID token claims did not match this sign-in');
  }
  return claims.sub;
}

function callback(state, waitMs) {
  const server = createServer();
  let timeout;
  const ready = new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(1455,'127.0.0.1',resolve);
  });
  const grant = new Promise((resolve,reject)=>{
    timeout = setTimeout(()=>reject(Error('authorization timed out')),waitMs);
    server.on('request',(req,res)=>{
      const url = new URL(req.url,redirect);
      if (req.method!=='GET' || url.pathname!=='/auth/callback' || url.searchParams.get('state')!==state) {
        res.writeHead(404,{'cache-control':'no-store'}).end();
        return;
      }
      const code = url.searchParams.get('code');
      if (url.searchParams.get('error') || !code) {
        res.writeHead(400,{'cache-control':'no-store'}).end('Authorization did not complete.');
        reject(Error('authorization declined or incomplete'));
        return;
      }
      res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store','referrer-policy':'no-referrer'})
        .end('Authorization response received. Check the terminal for the result.');
      resolve({code,clientId:url.searchParams.get('client_id')});
    });
  });
  return {ready,grant,close(){clearTimeout(timeout);server.close();}};
}

async function manualCallback(terminal,state) {
  for (;;) {
    const value = await terminal.question('After consent, paste the complete 127.0.0.1 callback URL here: ');
    let url;
    try { url=new URL(value.trim()); } catch { /* Ask again without echoing the response. */ }
    if (url?.origin!=='http://127.0.0.1:1455' || url.pathname!=='/auth/callback' ||
        url.searchParams.get('state')!==state || !url.searchParams.get('code')) {
      console.log('This callback did not match the current authorization attempt.');
      continue;
    }
    return {code:url.searchParams.get('code'),clientId:url.searchParams.get('client_id')};
  }
}

async function authorize(dir, manual) {
  await mkdir(dir,{recursive:true,mode:0o700});
  const permissions = await lstat(dir);
  if (!permissions.isDirectory() || permissions.mode&0o077 ||
      (process.getuid && permissions.uid!==process.getuid())) throw Error('select a private directory owned by this user');
  const hostFile = join(dir,'host-id');
  let hostId;
  try { hostId=(await readFile(hostFile,'utf8')).trim(); }
  catch (error) {
    if (error.code!=='ENOENT') throw error;
    hostId='urn:uuid:'+randomUUID();
    await writeFile(hostFile,hostId+'\n',{mode:0o600,flag:'wx'});
  }
  const path = join(dir,'grant.json');
  let previous;
  try { previous=JSON.parse(await readFile(path,'utf8')); }
  catch (error) {if(error.code!=='ENOENT')throw error;}

  const pendingPath = join(dir,'pending.json');
  let pending;
  if (manual) {
    try { pending=JSON.parse(await readFile(pendingPath,'utf8')); }
    catch (error) {if (error.code!=='ENOENT') throw error;}
  }
  if (!pending || pending.expiresAt<=Date.now()) {
    pending = {verifier:random(),state:random(),nonce:random(),expiresAt:Date.now()+(manual?900000:300000)};
    if (manual) {
      const staging=pendingPath+'.'+randomUUID()+'.tmp';
      await writeFile(staging,JSON.stringify(pending),{flag:'wx',mode:0o600});
      await rename(staging,pendingPath);
    }
  }
  const {verifier,state,nonce}=pending;
  const auth = new URL(issuer+'/api/accounts/authorize');
  auth.search = new URLSearchParams({
    client_id:previous?.clientId ?? dynamicClient,
    ext_agent_host_id:hostId,response_type:'code',redirect_uri:redirect,resource,
    scope:requiredScopes.join(' '),state,nonce,code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),
    ...(previous ? {} : {agent_name_hint:'Personal RSS'}),
  });

  const listener = callback(state,Math.max(1,pending.expiresAt-Date.now()));
  let terminal;
  let result;
  try {
    await listener.ready;
    console.log('Open this URL in a browser on this computer:\n'+auth);
    if (manual) {
      terminal = createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)});
      result = await Promise.race([listener.grant,manualCallback(terminal,state)]);
    } else {
      result = await listener.grant;
    }
  } finally {
    terminal?.close();
    listener.close();
  }

  if (manual) await unlink(pendingPath);
  const clientId=previous?.clientId ?? result.clientId;
  if (!/^oaiapp_[A-Za-z0-9_-]{1,120}$/.test(clientId ?? '') ||
      (result.clientId && result.clientId!==clientId)) throw Error('unexpected OAuth client');
  const token = await downloadJson(issuer+'/api/accounts/oauth/token',{
    method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,code:result.code,
      code_verifier:verifier,redirect_uri:redirect,resource}),
  });
  const subject = await validateIdentity(token.id_token,clientId,nonce);
  if (previous && previous.subject!==subject) throw Error('authorized account does not match the saved account');
  const scopes = String(token.scope??'').split(/\s+/);
  if (planScopes.some(scope=>!scopes.includes(scope)) || typeof token.access_token!=='string' ||
      typeof token.refresh_token!=='string' || token.token_type?.toLowerCase()!=='bearer' ||
      !Number.isSafeInteger(token.expires_in) || token.expires_in<60) {
    throw Error('authorization did not grant ChatGPT plan use');
  }
  const designation = path+'.'+randomUUID()+'.tmp';
  await writeFile(designation,JSON.stringify({
    clientId,subject,hostId,scope:scopes.join(' '),accessToken:token.access_token,
    refreshToken:token.refresh_token,expiresAt:Date.now()+token.expires_in*1000,
  })+'\n',{mode:0o600,flag:'wx'});
  await rename(designation,path);
  console.log('ChatGPT plan grant written to the selected private directory.');
}

const args=process.argv.slice(2);
const manual=args[0]==='--manual';
if (manual) args.shift();
if (args.length!==1) {
  console.log('Usage: node runtime/siwc-authorize.mjs [--manual] <private-directory>');
  process.exitCode=2;
} else {
  try { await authorize(resolve(args[0]),manual); }
  catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
