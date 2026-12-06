import PostalMime from 'postal-mime';
import {XMLBuilder} from 'fast-xml-parser';
import {escapeHtml} from './article-html.mjs';
import {hash} from './pipeline.mjs';

const maxMailBytes=20*1024*1024;
const mailTtlSeconds=365*24*60*60;
const builder=new XMLBuilder({ignoreAttributes:false,suppressEmptyNode:true});

export async function receiveNewsletter(message,env) {
  const sources=JSON.parse(env.PUBLISHER_PRIVATE_SOURCES??'{}');
  const source=Object.values(sources).find(x=>x.mailTo===message.to.toLowerCase());
  if (!source || !env.NEWSLETTER_ITEMS || message.rawSize>maxMailBytes) {
    message.setReject('This recipient does not accept this message');
    return;
  }
  const raw=await new Response(message.raw).arrayBuffer();
  if (raw.byteLength>maxMailBytes) {
    message.setReject('Message exceeds the newsletter size limit');
    return;
  }
  const parsed=await PostalMime.parse(raw);
  const received=Date.parse(message.headers.get('date')??'');
  const date=new Date(Number.isFinite(received) ? received : Date.now());
  const title=parsed.subject||'(no subject)';
  const body=parsed.html||`<pre>${escapeHtml(parsed.text??'')}</pre>`;
  const identity=parsed.messageId||`${date.toISOString()}\n${title}\n${body}`;
  const reverse=String(1e15-date.getTime()).padStart(16,'0');
  const key=`item:${source.mailbox}:${reverse}:${(await hash(identity)).slice(0,32)}`;
  await env.NEWSLETTER_ITEMS.put(key,JSON.stringify({title,from:message.from,date:date.toISOString(),html:body}),
    {expirationTtl:mailTtlSeconds});
}

export async function readNewsletter(binding,source) {
  if (!binding || !/^[a-z0-9._-]+$/.test(source.mailbox)) return new Response(null,{status:503});
  const listed=await binding.list({prefix:`item:${source.mailbox}:`,limit:50});
  const records=await Promise.all(listed.keys.map(key=>binding.get(key.name,{type:'json'})));
  const items=[];
  const seen=new Set();
  for (const record of records) {
    if (!record || typeof record.title!=='string' || typeof record.html!=='string' || !Number.isFinite(Date.parse(record.date))) continue;
    const id=record.date+record.title;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({title:record.title,pubDate:new Date(record.date).toUTCString(),guid:{'@_isPermaLink':'false','#text':id},
      author:record.from,description:record.html});
  }
  const rss=builder.build({rss:{'@_version':'2.0',channel:{title:source.title,link:source.id,item:items}}});
  return new Response(rss,{headers:{'content-type':'application/rss+xml; charset=utf-8'}});
}
