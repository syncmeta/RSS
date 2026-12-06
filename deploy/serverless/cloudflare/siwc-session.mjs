import {DurableObject} from 'cloudflare:workers';

const issuer = 'https://auth.openai.com/oauth/token';
const resource = 'https://api.openai.com/v1';
const sessionKey = 'siwc-session-v1';
const bootstrapKey = 'siwc-bootstrap-v1';
const solCatalogKey = 'siwc-sol-catalog-v1';
const tokenPattern = /^[A-Za-z0-9._~+/=-]{16,16384}$/;
const terminalErrors = new Set(['invalid_grant','invalid_refresh_token','token_expired',
  'refresh_token_expired','refresh_token_invalidated','refresh_token_reused']);
const scopes = ['offline_access','resource.invoke','chatgpt.tokens.use.direct'];
const enc = new TextEncoder();

function validGrant(grant, clientId, now, allowExpired = false) {
  if (grant?.clientId !== clientId || typeof grant.accessToken !== 'string' ||
      typeof grant.refreshToken !== 'string' || !tokenPattern.test(grant.accessToken) ||
      !tokenPattern.test(grant.refreshToken) || !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= 0 || (!allowExpired && grant.expiresAt <= now) ||
      grant.expiresAt > now + 3610000 || typeof grant.scope !== 'string') return false;
  const granted = new Set(grant.scope.split(/\s+/));
  return scopes.every(scope => granted.has(scope));
}

async function boundedJson(response, maxBytes = 65536) {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const utf8 = new TextDecoder('utf-8', {fatal:true});
  let text = '', size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return JSON.parse(text + utf8.decode());
      size += value.byteLength;
      if (size > maxBytes) throw Error('oversized-siwc-response');
      text += utf8.decode(value, {stream:true});
    }
  } finally {
    try { await reader.cancel(); } catch { /* The response may already be closed. */ }
    reader.releaseLock();
  }
}

function newestSol(models) {
  let model = null, version = -1;
  for (const entry of models) {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string') continue;
    const match = /^gpt-(\d{1,3})(?:\.(\d{1,3}))?-sol$/.exec(entry.slug);
    if (!match) continue;
    const candidate = Number(match[1])*1000+Number(match[2]??0);
    if (candidate <= version) continue;
    model = entry.slug;
    version = candidate;
  }
  return model;
}

// This class has no fetch route and is scoped to the selected RSS client.
// Keep the AES key as a Worker secret distinct from all archive credentials.
export class SiwcSession extends DurableObject {
  async #cryptoContext() {
    const {SIWC_ENABLED,SIWC_CLIENT_ID,SIWC_STATE_KEY} = this.env;
    if (SIWC_ENABLED !== 'yes' || typeof SIWC_CLIENT_ID !== 'string' ||
        !/^oaiapp_[A-Za-z0-9_-]{1,120}$/.test(SIWC_CLIENT_ID) || typeof SIWC_STATE_KEY !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(SIWC_STATE_KEY)) return null;
    const raw = Uint8Array.from(SIWC_STATE_KEY.match(/../g), byte=>parseInt(byte,16));
    const key = await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
    const aad = enc.encode(`${sessionKey}:${SIWC_CLIENT_ID}:${this.ctx.id}`);
    return {key,aad,clientId:SIWC_CLIENT_ID};
  }

  async #seal(grant, {key,aad}) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,enc.encode(JSON.stringify(grant)));
    return {iv,ciphertext};
  }

  async install(grant, bootstrapId) {
    return this.ctx.blockConcurrencyWhile(async()=>{
      const context=await this.#cryptoContext();
      if (!context) return {status:'disabled'};
      if (bootstrapId && await this.ctx.storage.get(bootstrapKey) === bootstrapId) return {status:'already-installed'};
      if (!validGrant(grant,context.clientId,Date.now(),!!bootstrapId)) return {status:'invalid-grant'};
      const {clientId,accessToken,refreshToken,expiresAt,scope}=grant;
      const sealed=await this.#seal({clientId,accessToken,refreshToken,expiresAt,scope},context);
      const values={[sessionKey]:sealed,[solCatalogKey]:null};
      if (bootstrapId) values[bootstrapKey]=bootstrapId;
      await this.ctx.storage.put(values);
      return {status:'installed'};
    });
  }

  async forScheduledTranslation() {
    return this.forTranslation(true);
  }

  async #readyGrant({accessToken,expiresAt}, withModel, renewed = false) {
    const grant={status:'ready',accessToken,expiresAt};
    if (renewed) grant.renewed=true;
    if (!withModel) return grant;
    let model=this.env.SIWC_MODEL;
    if (this.env.SIWC_MODEL_SELECTION==='latest-sol') {
      model=await this.#solModel(accessToken);
      if (!model) return {status:'sol-model-unavailable'};
    }
    return {...grant,model};
  }

  async #solModel(accessToken) {
    const now=Date.now();
    const cached=await this.ctx.storage.get(solCatalogKey);
    if (cached?.checkAt>now) return cached.model;
    let model=cached ? cached.model : this.env.SIWC_MODEL;
    let delay=5*60_000;
    try {
      const response=await fetch(`${resource}/models`,{redirect:'manual',signal:AbortSignal.timeout(7000),
        headers:{authorization:`Bearer ${accessToken}`,accept:'application/json'}});
      if (response.ok) {
        const catalog=await boundedJson(response,2*1024*1024);
        if (Array.isArray(catalog?.models)) {
          model=newestSol(catalog.models);
          delay=model ? 6*60*60_000 : delay;
        }
      } else {
        await response.body?.cancel();
      }
    } catch { /* Retain the last selection if the catalog cannot be read. */ }
    await this.ctx.storage.put(solCatalogKey,{model:model??null,checkAt:now+delay});
    return model;
  }

  async forTranslation(withModel = false) {
    return this.ctx.blockConcurrencyWhile(async()=>{
      const context=await this.#cryptoContext();
      if (!context) return {status:'disabled'};
      const stored=await this.ctx.storage.get(sessionKey);
      if (!stored) return {status:'authorization-required'};
      if (stored.rotating) return {status:'refresh-outcome-unknown'};
      const now=Date.now();
      if (stored.retryAt>now) return {status:'refresh-backoff'};
      let grant;
      try {
        const value=await crypto.subtle.decrypt({name:'AES-GCM',iv:stored.iv,additionalData:context.aad},context.key,stored.ciphertext);
        grant=JSON.parse(new TextDecoder().decode(value));
      } catch { return {status:'credential-storage-error'}; }
      if (grant.expiresAt > now+(withModel ? 75000 : 65000)) return this.#readyGrant(grant,withModel);

      // Record the attempt before I/O. A lost response could have already
      // rotated the token. On restart that ambiguity stops automatic replay.
      await this.ctx.storage.put(sessionKey,{...stored,rotating:true});
      let response;
      try {
        response=await fetch(issuer,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(9000),
          headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json'},
          body:new URLSearchParams({grant_type:'refresh_token',client_id:context.clientId,refresh_token:grant.refreshToken,resource})});
      } catch { return {status:'refresh-outcome-unknown'}; }
      if (response.status===429 || response.status===503) {
        try { await response.body?.cancel(); } catch { /* HTTP status is already known. */ }
        await this.ctx.storage.put(sessionKey,{...stored,retryAt:now+300000});
        return {status:'refresh-backoff'};
      }
      let next;
      try { next=await boundedJson(response); } catch { return {status:'refresh-outcome-unknown'}; }
      if (!response.ok) {
        if (terminalErrors.has(next?.error)) {
          await this.ctx.storage.delete(sessionKey);
          return {status:'authorization-required'};
        }
        return {status:'refresh-outcome-unknown'};
      }
      if (typeof next?.token_type!=='string' || next.token_type.toLowerCase()!=='bearer' || !Number.isSafeInteger(next.expires_in) ||
          next.expires_in<60 || next.expires_in>3600 || next.refresh_token===grant.refreshToken) return {status:'refresh-outcome-unknown'};
      const replacement={clientId:context.clientId,accessToken:next.access_token,refreshToken:next.refresh_token,
        expiresAt:now+next.expires_in*1000,scope:next.scope??grant.scope};
      if (!validGrant(replacement,context.clientId,now)) return {status:'refresh-outcome-unknown'};
      // Both rotated tokens become visible together, before any model request.
      await this.ctx.storage.put(sessionKey,await this.#seal(replacement,context));
      return this.#readyGrant(replacement,withModel,true);
    });
  }
}
