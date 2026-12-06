import {transformResponse} from './adapters.mjs';
import {articleHtml} from './article-html.mjs';
import {fetchLinuxDoNews,linuxDoNews} from './linux-do.mjs';
import {readNewsletter} from './newsletters.mjs';
import {normalizePublisherFeed} from './publisher-feed.mjs';
import {Pipeline, hash} from './pipeline.mjs';
import {runTick} from './scheduler.mjs';

export const tasksByCron = Object.freeze({
  '*/2 * * * *': 'fetch',
  '* * * * *': 'archive',
  '1-59/2 * * * *': 'backup',
});
const hubOrigin = 'https://rsshub.internal.invalid';
const digest = /^[a-f0-9]{64}$/;
const nonce = /^[a-f0-9-]{36}$/;
const noStore = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'};
const denied = () => new Response(null, {status: 404, headers: noStore});

export function approvedSources(routes) {
  const sources = Object.create(null);
  for (const [ref, route] of Object.entries(routes ?? {})) {
    const path = typeof route === 'string' ? route : route?.path;
    if (!/^hub-[a-z0-9-]{1,75}$/.test(ref) || typeof path !== 'string' ||
      !/^\/(?:[A-Za-z0-9_~.-]+\/)*[A-Za-z0-9_~.-]+$/.test(path) ||
      path.split('/').some(segment => segment === '.' || segment === '..')) throw Error('unapproved-rsshub-route');
    const query = new URLSearchParams({format:'atom'});
    if (typeof route !== 'string') {
      query.set('limit','5');
      if (route.filterTitle === '，' && path === '/twitter/user/mingchikuo') query.set('filter_title',route.filterTitle);
      if (route.fullText === true && path.startsWith('/caixin/')) query.set('fulltext','true');
    }
    sources[ref] = hubOrigin + path + '?' + query;
  }
  return sources;
}

function publisherSources(value = {}) {
  const entries = Object.entries(value);
  for (const [key,source] of entries) {
    const url = new URL(source.url);
    if (!/^publisher-[a-z0-9-]{1,65}$/.test(key) || url.protocol !== 'https:' ||
        url.username || url.password || url.hash || !source.title ||
        (source.articleSelector && !Array.isArray(source.articleHosts))) throw Error('unapproved-publisher-source');
  }
  return Object.fromEntries(entries);
}

export async function scheduledTask(controller, env, options = {}) {
  const role = tasksByCron[controller.cron];
  if (!role || !Object.hasOwn(tasksByCron, controller.cron)) return {enabled:false};
  const direct = options.fetchSource ?? fetch;
  const privatePublishers = env.PUBLISHER_PRIVATE_SOURCES ? JSON.parse(env.PUBLISHER_PRIVATE_SOURCES) : {};
  if (Object.values(privatePublishers).some(source=>!/^urn:personal-rss:[a-z0-9-]+$/.test(source.id??''))) {
    throw Error('private-publisher-identity');
  }
  if (Object.values(env.PUBLISHER_SOURCES??{}).some(source=>source.articleCookie)) {
    throw Error('private-publisher-credential');
  }
  const publishers = publisherSources({...env.PUBLISHER_SOURCES,...privatePublishers});
  const newsletters=new Map(Object.values(privatePublishers).filter(source=>source.mailbox).map(source=>[source.url,source]));
  const latepostList = 'https://www.latepost.com/site/index';
  const jsonUrls = new Set(Object.values(publishers).filter(source=>source.format==='geekpark-column').map(source=>source.url));
  const htmlUrls = new Set(Object.values(publishers).filter(source=>source.format==='jike-topic').map(source=>source.url));
  return runTick(controller, {...env, TASK_ROLE: role, DAILY_JOB_LIMIT: undefined}, {
    ...options,
    additionalSources: {...approvedSources(env.RSSHUB_ROUTES),
      ...Object.fromEntries(Object.entries(publishers).map(([key,source])=>[key,source.url]))},
    transformResponse: (ref,response) => publishers[ref]
      ? normalizePublisherFeed(response,publishers[ref],direct)
      : (options.transformResponse ?? transformResponse)(ref,response),
    async fetchSource(url, settings) {
      if (newsletters.has(url)) return readNewsletter(env.NEWSLETTER_ITEMS,newsletters.get(url));
      if (new URL(url).origin !== hubOrigin) {
        if (url===linuxDoNews && env.LINUX_DO_BROWSER) return fetchLinuxDoNews(env.LINUX_DO_BROWSER);
        if (url===latepostList && Object.values(publishers).some(source=>source.format==='latepost')) {
          return direct(url,{...settings,method:'POST', headers:{accept:'application/json'},
            body:new URLSearchParams({page:'1',limit:'5',programa:'0'})});
        }
        if (jsonUrls.has(url)) return direct(url,{...settings,headers:{...settings.headers,accept:'application/json'}});
        if (htmlUrls.has(url)) return direct(url,{...settings,headers:{...settings.headers,accept:'text/html','user-agent':'Mozilla/5.0'}});
        return direct(url, settings);
      }
      if (!env.RSSHUB) throw Error('rsshub-binding-missing');
      return env.RSSHUB.fetch(new Request(url, settings));
    },
  });
}

async function readCommand(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('missing-body');
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 240000) { await reader.cancel(); throw Error('command-too-large'); }
      text += decoder.decode(value, {stream:true});
    }
    return JSON.parse(text + decoder.decode());
  } finally { reader.releaseLock(); }
}

// Only the dedicated executor can claim a job or deliver a result. A lease
// that expires while the model may have run becomes uncertain, not retryable.
export async function executeTranslationCommand(pipeline, command) {
  const now = pipeline.now();
  if (command.op === 'claim') {
    await pipeline.sql("UPDATE dp_translation SET state='uncertain',review_reason='translation-lease-expired' WHERE state='running' AND lease_until<=?",now);
    const lease = crypto.randomUUID();
    const requested=command.contentHash??null;
    if(requested!==null&&!digest.test(requested))throw Error('invalid-content-hash');
    const [job] = await pipeline.sql(`UPDATE dp_translation SET state='running',lease=?,lease_until=?
      WHERE content_hash=(SELECT content_hash FROM dp_translation WHERE state='ready' AND next_attempt_ms<=?
        AND (? IS NULL OR content_hash=?) ORDER BY rowid LIMIT 1)
      RETURNING content_hash,source_key,review_reason`, lease, now + 3600000, now, requested, requested);
    if (!job) return null;
    return {contentHash:job.content_hash, lease, source:JSON.parse(await pipeline.get(job.source_key)),reviewReason:job.review_reason};
  }
  if (!digest.test(command.contentHash) || !nonce.test(command.lease)) throw Error('invalid-lease');
  if (command.op === 'uncertain') {
    const reason=typeof command.reason==='string' && /^[a-z0-9-]{1,60}$/.test(command.reason) ? command.reason : 'translation-result-unknown';
    const retry=command.retry===true ? 1 : 0;
    const [job] = await pipeline.sql(`UPDATE dp_translation SET
        state=CASE WHEN ?=1 AND retry_count=0 THEN 'ready' ELSE 'uncertain' END,
        retry_count=retry_count+CASE WHEN ?=1 AND retry_count=0 THEN 1 ELSE 0 END,
        next_attempt_ms=CASE WHEN ?=1 AND retry_count=0 THEN ? ELSE next_attempt_ms END,
        review_reason=? WHERE content_hash=? AND lease=? AND state='running' RETURNING state`,
      retry,retry,retry,now+10*60_000,reason,command.contentHash,command.lease);
    return job ?? {accepted:false};
  }
  const format=command.format??'text';
  if (!['text','html'].includes(format)) throw Error('invalid-translation');
  if (command.op !== 'finish' || !['zh-CN','zh-Hant'].includes(command.locale??'zh-CN') || typeof command.title !== 'string' || !command.title.trim() || command.title.length > 8192 ||
      typeof command.text !== 'string' || !command.text.trim() || command.text.length > (format==='html' ? 256*1024 : 120000) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(command.title+command.text)) throw Error('invalid-translation');
  const body=format==='html' ? articleHtml(command.text) : command.text;
  if (!body.trim()) throw Error('invalid-translation');
  const text = JSON.stringify({version:1, locale:command.locale??'zh-CN', source:command.contentHash,
    title:command.title,text:body,...(format==='html' ? {format} : {})});
  const sha256 = await hash(text), key = 'o/' + sha256;
  const [job] = await pipeline.sql('SELECT state,output_key,lease,lease_until FROM dp_translation WHERE content_hash=?', command.contentHash);
  if (job?.lease !== command.lease) return {accepted:false};
  if (job.state === 'done') return {accepted:job.output_key === key};
  if (job.state !== 'running' || job.lease_until <= now) return {accepted:false};
  await pipeline.put(key, text);
  const statements = await pipeline.batch([
    ["UPDATE dp_translation SET state='done',output_key=?,review_reason=NULL,next_attempt_ms=0 WHERE content_hash=? AND lease=? AND state='running' AND lease_until>?",key,command.contentHash,command.lease,pipeline.now()],
    ["INSERT OR IGNORE INTO dp_archive(object_key,sha256) SELECT ?,? FROM dp_translation WHERE content_hash=? AND lease=? AND state='done' AND output_key=?",key,sha256,command.contentHash,command.lease,key],
  ]);
  return {accepted:statements[0].meta.changes === 1 || (await pipeline.sql("SELECT 1 FROM dp_translation WHERE content_hash=? AND lease=? AND state='done' AND output_key=?",command.contentHash,command.lease,key)).length === 1};
}

export default {
  async scheduled(controller, env, ctx) { ctx.waitUntil(scheduledTask(controller, env)); },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.TRANSLATION_ENABLED !== 'yes' || url.hostname !== env.EXECUTOR_HOST || url.pathname !== '/v1/work' || url.search || request.method !== 'POST') return denied();
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') ?? '');
    if (!token || !digest.test(env.EXECUTOR_TOKEN_SHA256 ?? '')) return denied();
    const expected = env.EXECUTOR_TOKEN_SHA256, actual = await hash(token[1]);
    let difference = 0;
    for (let i=0;i<64;i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
    if (difference) return denied();
    try {
      const pipeline = new Pipeline(env.STATE, env.ATOMS);
      const command = await readCommand(request);
      const result = await executeTranslationCommand(pipeline, command);
      return Response.json(result, {headers:noStore});
    } catch { return Response.json({ok:false}, {status:422,headers:noStore}); }
  },
};
