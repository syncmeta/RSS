import { hash } from './pipeline.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const requestPath = /^\/([a-f0-9]{32})\/([A-Za-z0-9_-]{43})$/;
const privateHeaders = {
  'cache-control': 'no-store',
  'cdn-cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};
const empty = status => new Response(null, {status, headers:privateHeaders});

function sameDigest(actual, expected) {
  if (!digestPattern.test(expected ?? '')) return false;
  let mismatch = 0;
  for (let i = 0; i < 64; i++) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}

// storage is a private, read-only Guangzhou COS adapter. The public request
// never supplies a bucket, raw COS object path, or upstream URL.
export function createCosReader({hostname, tokenHashFor, storage}) {
  return async function read(request) {
    const url = new URL(request.url);
    const match = requestPath.exec(url.pathname);
    if (url.hostname !== hostname || url.search || !['GET','HEAD'].includes(request.method) || !match) return empty(404);
    const [, handle, token] = match;
    if (!sameDigest(await hash(token), await tokenHashFor(handle))) return empty(404);

    let manifest;
    try { manifest = await storage.head(handle); } catch { return empty(503); }
    if (!manifest || manifest.resource !== handle || manifest.version !== 1) return empty(503);
    for (const candidate of [manifest.current, manifest.previous]) {
      if (!candidate || !digestPattern.test(candidate.sha256) || !Number.isFinite(Date.parse(candidate.modified))) continue;
      let body;
      try { body = await storage.object('o/' + candidate.sha256); } catch { continue; }
      if (typeof body !== 'string' || body.length > 2_097_152 || await hash(body) !== candidate.sha256) continue;
      const tag = '"' + candidate.sha256 + '"';
      const cacheTag = request.headers.get('if-none-match');
      const since = request.headers.get('if-modified-since');
      const unchanged = cacheTag
        ? cacheTag.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag)
        : !!since && Date.parse(since) >= Date.parse(candidate.modified);
      const headers = {...privateHeaders, 'content-type':'application/atom+xml; charset=utf-8', etag:tag, 'last-modified':new Date(candidate.modified).toUTCString()};
      return new Response(unchanged || request.method === 'HEAD' ? null : body, {status:unchanged ? 304 : 200, headers});
    }
    return empty(503);
  };
}
