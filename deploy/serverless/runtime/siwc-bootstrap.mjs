// Submit a fresh, encrypted authorization grant to the private activation workflow.
import {readFile,stat} from 'node:fs/promises';
import {randomBytes,randomUUID} from 'node:crypto';

async function readPrivate(path) {
  const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Grant and key files must have mode 0600');
  return (await readFile(path,'utf8')).trim();
}

async function main() {
  const [configPath,grantPath,keyPath] = process.argv.slice(2);
  if (!configPath || !grantPath || !keyPath) {
    throw new Error('Usage: node siwc-bootstrap.mjs <Wrangler JSON> <grant.json> <bootstrap-key-file>');
  }
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(account??'') || !token) throw new Error('Cloudflare account and API token are required');
  const config = JSON.parse(await readFile(configPath,'utf8'));
  const workflow = config.workflows?.find(item=>item.class_name==='FeedRefresh')?.name;
  if (!workflow) throw new Error('FeedRefresh workflow is missing');
  const grant = JSON.parse(await readPrivate(grantPath));
  if (!grant.accessToken || !grant.refreshToken || grant.clientId !== config.vars?.SIWC_CLIENT_ID) {
    throw new Error('Grant must belong to the configured client');
  }
  const hexKey = await readPrivate(keyPath);
  if (!/^[a-f0-9]{64}$/i.test(hexKey)) throw new Error('Invalid bootstrap key');

  const id = 'siwc-bootstrap-' + randomUUID();
  const iv = randomBytes(12);
  const key = await crypto.subtle.importKey('raw',Buffer.from(hexKey,'hex'),'AES-GCM',false,['encrypt']);
  const enc = new TextEncoder();
  const data = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode('personal-rss:siwc-bootstrap:'+id)},key,
    enc.encode(JSON.stringify({grant,validUntil:Date.now()+4*60_000})));
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workflows/${encodeURIComponent(workflow)}/instances`;
  const response = await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20_000),
    headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:JSON.stringify({instance_id:id,params:{siwcBootstrap:{iv:iv.toString('base64'),data:Buffer.from(data).toString('base64')}}})});
  if (!response.ok || !(await response.json()).success) throw new Error('Cloudflare could not start the activation workflow');
  console.log(id);
}

main().catch(error=>{
  console.error(error instanceof SyntaxError?'Invalid local JSON':error.message);
  process.exitCode=1;
});
