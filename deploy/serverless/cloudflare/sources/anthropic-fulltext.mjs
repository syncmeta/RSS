const ORIGIN = 'https://www.anthropic.com';
const AGENT = 'RSSPersonalNative/1.0';
const ROBOTS_KEY = ORIGIN + '/robots.txt?rss-personal-policy=v1';
export const articleCacheKey = link => link + '?rss-personal-fulltext=v1';
export const robotsCacheKey = ROBOTS_KEY;
export function robotsAllows(text, path) {
  const groups=[];let group={agents:[],rules:[],hasRules:false};
  for (const line of text.split(/\r?\n/)) {
    const match=/^\s*([\w-]+)\s*:\s*([^#]*)/.exec(line);if(!match)continue;
    const key=match[1].toLowerCase(),value=match[2].trim();
    if(key==='user-agent') {if(group.hasRules){groups.push(group);group={agents:[],rules:[],hasRules:false};}group.agents.push(value.toLowerCase());}
    else if((key==='allow'||key==='disallow')&&group.agents.length){group.hasRules=true;if(value)group.rules.push({allow:key==='allow',path:value});}
  }
  groups.push(group);
  let specificity=-1,selected=[];
  for(const g of groups)for(const agent of g.agents){const score=agent==='*'?0:AGENT.toLowerCase().includes(agent)?agent.length:-1;if(score>specificity){specificity=score;selected=[g];}else if(score>=0&&score===specificity&&!selected.includes(g))selected.push(g);}
  let best=-1,allowed=true;
  for(const g of selected)for(const rule of g.rules){
    const pattern=rule.path;const anchored=pattern.endsWith('$');const core=anchored?pattern.slice(0,-1):pattern;
    const regex='^'+core.split('*').map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+(anchored?'$':'');
    if(new RegExp(regex).test(path)){const size=core.replaceAll('*','').length;if(size>best||(size===best&&rule.allow)){best=size;allowed=rule.allow;}}
  }
  return allowed;
}
async function drain(response, limit) {
  if(!response.body)throw Error('empty-body');const reader=response.body.getReader();let bytes=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>limit){await reader.cancel();throw Error('size-limit');}}}finally{reader.releaseLock();}
}
async function policy(cache, stats) {
  let response;try{response=await cache?.match(ROBOTS_KEY);}catch{}
  if(!response){stats.policy_fetches++;response=await fetch(ORIGIN+'/robots.txt',{redirect:'manual',headers:{'User-Agent':AGENT},signal:AbortSignal.timeout(5000)});if(response.status!==200)return null;const text=await response.text();if(text.length>65536)return null;response=new Response(text,{headers:{'cache-control':'public, max-age=3600'}});try{await cache?.put(ROBOTS_KEY,response.clone());}catch{}}
  return response.text();
}
export async function extractArticle(link, fetchArticle=fetch) {
  const u=new URL(link);if(u.origin!==ORIGIN||!u.pathname.startsWith('/research/')||u.search||u.hash)return null;
  const upstream=await fetchArticle(link,{redirect:'manual',headers:{Accept:'text/html','User-Agent':AGENT},signal:AbortSignal.timeout(5000)});
  if(upstream.status!==200||!/text\/html/i.test(upstream.headers.get('content-type')||'')||/noarchive|nosnippet|noai|none/i.test(upstream.headers.get('x-robots-tag')||''))return null;
  const selector='article div[class$="_body"]';let count=0,text='',skip=0,forbidden=false,jsonld='';
  const rewritten=new HTMLRewriter()
    .on(selector,{element(){count++;},text(t){if(!skip&&text.length<=120000)text+=t.text;}})
    .on(selector+' p, '+selector+' h2, '+selector+' h3, '+selector+' li, '+selector+' pre, '+selector+' figcaption, '+selector+' tr',{element(){if(text.length<=120000)text+='\n\n';}})
    .on(selector+' script, '+selector+' style, '+selector+' noscript',{element(e){skip++;e.onEndTag(()=>{skip--;});}})
    .on('meta[name="robots"], meta[name="googlebot"]',{element(e){if(/noarchive|nosnippet|noai|none/i.test(e.getAttribute('content')||''))forbidden=true;}})
    .on('script[type="application/ld+json"]',{text(t){if(jsonld.length<65536)jsonld+=t.text;}})
    .transform(upstream);
  await drain(rewritten,1024*1024);
  text=text.replace(/[\t ]+/g,' ').replace(/\n[\t ]+/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  if(forbidden||/"isAccessibleForFree"\s*:\s*false/.test(jsonld)||count!==1||text.length<500||text.length>60000)return null;
  return text;
}
export async function enrichEngineering(items, options={}) {
  const cache=options.articleCache===undefined?caches.default:options.articleCache;
  const stats=options.stats||{};stats.policy_fetches=0;stats.article_fetches=0;stats.fulltext_count=0;
  let rules;try{rules=await policy(cache,stats);}catch{return items;}
  if(rules===null)return items;
  const result=await Promise.all(items.map(async item=>{
    if(!robotsAllows(rules,new URL(item.link).pathname))return {...item};
    try{const hit=await cache?.match(articleCacheKey(item.link));if(hit){const content=await hit.text();if(content.length>=500&&content.length<=120000)return {...item,content};}}catch{}
    return {...item};
  }));
  // One new article per uncached feed build bounds origin traffic and CPU.
  const missing=result.find(x=>!x.content&&new URL(x.link).pathname.startsWith('/research/')&&robotsAllows(rules,new URL(x.link).pathname));
  if(missing){
    stats.article_fetches++;
    try{const content=await extractArticle(missing.link,options.fetchArticle||fetch);if(content){missing.content=content;try{await cache?.put(articleCacheKey(missing.link),new Response(content,{headers:{'cache-control':'public, max-age=86400','content-type':'text/plain; charset=utf-8'}}));}catch{}}}catch{}
  }
  let total=0;for(const item of result)if(item.content){if(total+item.content.length>60000)delete item.content;else total+=item.content.length;}
  stats.fulltext_count=result.filter(x=>x.content).length;
  return result;
}
