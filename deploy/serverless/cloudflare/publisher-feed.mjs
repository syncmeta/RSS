import { XMLParser, XMLValidator } from 'fast-xml-parser';

const parser = new XMLParser({ignoreAttributes:false,parseTagValue:false,trimValues:false});
export const PUBLISHER_ATOM_GENERATOR = 'Personal RSS publisher adapter';
const MAX_BYTES = 2 * 1024 * 1024;
const credentialQuery = /^(token|key|access_token|api_key|auth|authorization|access_key|password|secret)$/i;
const esc = value => String(value).replace(/[&<>"']/g, char => (
  {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]
));
const asArray = value => Array.isArray(value) ? value : value == null ? [] : [value];
const text = value => typeof value === 'string' ? value : value?.['#text'] ?? '';

function authorNames(value) {
  const authors = asArray(value).flatMap(author => {
    const raw = text(author?.name ?? author).trim();
    const name = (raw.match(/^\S+@\S+\s*\((.+)\)$/)?.[1] ?? raw.split(/\s*<[^<>]*@[^<>]*>$/)[0]).trim();
    return name && !/\S+@\S+/.test(name) ? [name] : [];
  });
  return [...new Set(authors)];
}

function linkFrom(value, base) {
  for (const data of asArray(value)) {
    if (data?.['@_rel'] && data['@_rel'] !== 'alternate') continue;
    try {
      const raw = String(data?.['@_href'] ?? text(data)).trim();
      if (!raw) continue;
      const url = new URL(raw,base);
      if (url.protocol !== 'https:' || url.username || url.password) continue;
      for (const key of [...url.searchParams.keys()]) {
        if (credentialQuery.test(key)) {
          url.searchParams.delete(key);
        }
      }
      return url.href;
    } catch { /* A feed may omit an article URL. */ }
  }
  return '';
}

async function boundedText(response, limit = MAX_BYTES) {
  if (!response.body) throw Error('feed-no-body');
  let size = 0, out = '';
  const utf8 = new TextDecoder();
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > limit) throw Error('feed-too-large');
    out += utf8.decode(bytes,{stream:true});
  }
  return out + utf8.decode();
}

async function article(link, source, fetchImpl) {
  if (!link || !source.articleHosts.includes(new URL(link).hostname)) return '';
  const headers = new Headers({accept:'text/html'});
  if (source.articleCookie) headers.set('cookie',source.articleCookie);
  const response = await fetchImpl(link,{
    redirect:'manual',signal:AbortSignal.timeout(10000),headers,
  });
  if (!response.ok || !/^text\/html/i.test(response.headers.get('content-type') ?? '')) return '';
  let output = '';
  await boundedText(new HTMLRewriter()
    .on(source.articleSelector,{
      element(element) { element.onEndTag(() => { output += '\n\n'; }); },
      text(node) { if (output.length < 60000) output += node.text; },
    })
    .on('p,li,h2,h3,h4,pre,blockquote',{
      element(element) {element.onEndTag(() => { output += '\n\n'; });},
    })
    .transform(response));
  const value = output.replace(/\r/g,'').replace(/\n{3,}/g,'\n\n').trim();
  if (source.format === 'the-diff' && /This post is for (paying subscribers|members) only/i.test(value)) return '';
  return value.length >= 450 && value.length <= 60000 ? value : '';
}

async function sinocismArticle(link, current, source, fetchImpl) {
  if (current.value.length >= 4000 && !/>\s*Read more\s*</i.test(current.value.slice(-600))) return current;
  const url = new URL(link);
  if (url.origin !== 'https://sinocism.com' || !/^\/p\/[\w-]+\/?$/.test(url.pathname)) return null;
  const endpoint = new URL('/api/v1/posts/'+url.pathname.split('/')[2],url.origin);
  const response = await fetchImpl(endpoint,{
    redirect:'manual',signal:AbortSignal.timeout(10000),headers:{accept:'application/json',cookie:source.articleCookie},
  });
  if (!response.ok) return null;
  const {body_html: body} = JSON.parse(await boundedText(response));
  return typeof body === 'string' && body.length > current.value.length &&
    !/>\s*Read more\s*</i.test(body.slice(-600)) ? {value:body,type:'html'} : null;
}

function bodyOf(entry, isAtom) {
  const content = isAtom ? entry.content ?? entry.summary : entry['content:encoded'] ?? entry.description;
  const body = text(content);
  if (!body.trim()) return {value:'',type:'text'};
  const kind = content?.['@_type'];
  // Feed CDATA is carried through fast-xml-parser as text. Preserve inline links and
  // images in a publisher's HTML payload, but keep XHTML trees out of this path.
  return {value:body,type:kind==='html'||(!isAtom&&/<[a-z][^>]*>/i.test(body))?'html':'text'};
}

async function scrubPrivateHtml(content,base,credentials) {
  const rewriter = new HTMLRewriter().on('[href],[src],[srcset]',{
    element(element) {
      for (const attr of ['href','src','srcset']) {
        const raw = element.getAttribute(attr);
        if (!raw) continue;
        if (credentials.some(value=>value.length>=8&&(raw.includes(value)||raw.includes(encodeURIComponent(value))))) {
          element.removeAttribute(attr);
          continue;
        }
        if (attr!=='srcset') {
          const clean = linkFrom(raw,base);
          if (clean) element.setAttribute(attr,clean);
          else element.removeAttribute(attr);
        }
      }
    },
  });
  return boundedText(rewriter.transform(new Response(content)));
}

export async function normalizePublisherFeed(response, source, fetchImpl = fetch) {
  if (source.format === 'geekpark-column') return normalizeGeekpark(response,source,fetchImpl);
  if (source.format === 'latepost') return normalizeLatepost(response,source,fetchImpl);
  if (source.format === 'jike-topic') return normalizeJikeTopic(response,source);
  const xml = await boundedText(response, source.largeFeed ? 8*1024*1024 : MAX_BYTES);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g,''))||XMLValidator.validate(xml)!==true) throw Error('invalid-source-feed');
  const doc = parser.parse(xml);
  const isAtom = Boolean(doc.feed);
  const channel = doc.feed ?? doc.rss?.channel;
  if (!channel) throw Error('unsupported-source-feed');
  const privateUrl = new URL(source.url);
  const privateValues = [...privateUrl.searchParams]
    .filter(([key])=>credentialQuery.test(key)).map(([,value])=>value);
  if (source.privateUrlPath) {
    privateValues.push(decodeURIComponent(privateUrl.pathname.split('/').filter(Boolean).at(-1)).replace(/\.(?:rss|xml)$/i,''));
  }

  const entries = [];
  const seen = new Set();
  for (const item of asArray(isAtom?channel.entry:channel.item)) {
    if (entries.length>=(source.largeFeed ? 3 : 20)) break;
    const link = linkFrom(item.link,source.url);
    const id = text(isAtom?item.id:item.guid).trim() || link;
    const title = text(item.title).trim();
    const time = Date.parse(text(item.published ?? item.updated ?? item.pubDate ?? item['dc:date']));
    if (!id || !title || !Number.isFinite(time) || seen.has(id)) continue;
    seen.add(id);
    let content = bodyOf(item,isAtom);
    if (source.format === 'sinocism') {
      if (!link) continue;
      content = await sinocismArticle(link,content,source,fetchImpl);
      if (!content) continue;
    }
    if (source.scrubPrivateHtml && content.type === 'html') {
      content.value = await scrubPrivateHtml(content.value,link||source.url,privateValues);
    }
    if (source.articleSelector && entries.length < 3) {
      // Fail this snapshot when the required public article body is unavailable.
      // The existing published snapshot survives instead of switching to previews.
      const fulltext = await article(link,source,fetchImpl);
      if (!fulltext && source.format === 'the-diff') continue;
      if (!fulltext) throw Error('source-article-incomplete');
      content = {type:'text',value:fulltext};
    }
    if (!content.value) continue;
    const authors = isAtom
      ? authorNames(item.author ?? item.source?.author ?? channel.author)
      : authorNames(item['dc:creator'] ?? item['dcterms:creator'] ?? item.author);
    entries.push({id,title,link,date:new Date(time).toISOString(),content,authors});
    if (source.articleSelector && entries.length===3) break;
  }
  const normalized = renderAtom(entries,text(channel.title).trim() || source.title,source.id ?? source.url);
  if (!source.id) return normalized;
  const atom = await normalized.text();
  for (const value of privateValues) {
    if (value.length >= 8 && (atom.includes(value)||atom.includes(encodeURIComponent(value)))) {
      throw Error('private-source-credential-in-content');
    }
  }
  return new Response(atom,{headers:normalized.headers});
}

async function normalizeJikeTopic(response,source) {
  let state = '';
  await boundedText(new HTMLRewriter().on('script#__NEXT_DATA__',{
    text(node) {state += node.text;},
  }).transform(response));
  const {topic,posts} = JSON.parse(state).props.pageProps;
  const entries = [];
  for (const post of posts) {
    if (entries.length===10) break;
    if (post.type!=='ORIGINAL_POST' || !/^[a-f0-9]{24}$/i.test(post.id) ||
        !Number.isFinite(Date.parse(post.createdAt))) continue;
    const link = 'https://m.okjike.com/originalPosts/'+post.id;
    const title = post.content?.trim().split('\n')[0] || post.linkInfo?.title || topic.content;
    const pictures = (post.pictures??[]).map(picture=>linkFrom(picture.picUrl,link)).filter(Boolean);
    const related = linkFrom(post.linkInfo?.originalLinkUrl ?? post.linkInfo?.linkUrl,link);
    const content = esc(post.content??'').replace(/\r?\n/g,'<br>')+
      (related ? '<p><a href="'+esc(related)+'">'+esc(post.linkInfo?.title||'相关链接')+'</a></p>' : '')+
      pictures.map(url=>'<p><img src="'+esc(url)+'"></p>').join('');
    if (content) entries.push({id:link,link,title,date:new Date(post.createdAt).toISOString(),content:{type:'html',value:content}});
  }
  return renderAtom(entries,topic.content||source.title,source.url);
}

async function normalizeGeekpark(response,source,fetchImpl) {
  const list = JSON.parse(await boundedText(response)).column?.posts;
  if (!Array.isArray(list)) throw Error('invalid-geekpark-column');
  const entries = [];
  for (const row of list.slice(0,3)) {
    const id = String((row.post ?? row).id);
    if (!/^\d+$/.test(id)) continue;
    const reply = await fetchImpl('https://mainssl.geekpark.net/api/v1/posts/'+id, {
      redirect:'manual',signal:AbortSignal.timeout(10000),headers:{accept:'application/json'},
    });
    if (!reply.ok) throw Error('geekpark-article-fetch');
    const item = JSON.parse(await boundedText(reply)).post;
    const time = Number(item?.published_timestamp)*1000;
    if (!Number.isSafeInteger(time) || !item.title || typeof item.content !== 'string' || !item.content.trim()) {
      throw Error('geekpark-article-content');
    }
    entries.push({id:'geekpark-'+id,title:item.title,link:'https://www.geekpark.net/news/'+id,
      date:new Date(time).toISOString(),content:{type:'html',value:item.content},
      authors:authorNames(asArray(item.authors).map(author=>author?.nickname))});
  }
  return renderAtom(entries,source.title,source.url);
}

function renderAtom(entries,title,sourceUrl) {
  if (!entries.length) throw Error('empty-source-feed');
  const updated = entries.map(entry=>entry.date).sort().at(-1);
  const generator = entries.some(entry => entry.authors?.length)
    ? '<generator>' + PUBLISHER_ATOM_GENERATOR + '</generator>' : '';
  const atom = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom"><id>' + esc(sourceUrl) + '</id><title>' +
    esc(title) + '</title><updated>' + updated + '</updated><author><name>' + esc(title) + '</name></author>' + generator +
    entries.map(entry => '<entry><id>' + esc(entry.id) + '</id><title>' + esc(entry.title) +
      '</title><updated>' + entry.date + '</updated><published>' + entry.date + '</published>' +
      (entry.link ? '<link href="' + esc(entry.link) + '"/>' : '') +
      (entry.authors ?? []).map(name => '<author><name>' + esc(name) + '</name></author>').join('') +
      '<content type="' + entry.content.type + '">' + esc(entry.content.value) + '</content></entry>').join('') +
    '</feed>';
  return new Response(atom,{headers:{'Content-Type':'application/atom+xml; charset=utf-8'}});
}

function latepostDate(value, now) {
  const offset = 8*3600000;
  const localNow = new Date(now+offset);
  const relative = /^\s*(今天|昨天|前天)\s*(\d{1,2}):(\d{2})\s*$/.exec(value);
  if (relative) {
    const [,day,hour,minute] = relative;
    if (Number(hour)>23 || Number(minute)>59) throw Error('latepost-article-date');
    const daysAgo = {今天:0,昨天:1,前天:2}[day];
    const timestamp = Date.UTC(localNow.getUTCFullYear(),localNow.getUTCMonth(),
      localNow.getUTCDate()-daysAgo,Number(hour),Number(minute))-offset;
    return new Date(timestamp).toISOString();
  }
  const match = /(?:(\d{4})年)?\s*(\d{1,2})月\s*(\d{1,2})日\s*(\d{1,2}):(\d{2})/.exec(value);
  if (!match) throw Error('latepost-article-date');
  const [,year,month,day,hour,minute] = match;
  const currentYear = localNow.getUTCFullYear();
  const timeForYear = y => Date.UTC(y,Number(month)-1,Number(day),Number(hour),Number(minute))-offset;
  let time = timeForYear(year ? Number(year) : currentYear);
  if (!year && time>now+86400000) time = timeForYear(currentYear-1);
  return new Date(time).toISOString();
}

async function normalizeLatepost(response,source,fetchImpl) {
  const rows = JSON.parse(await boundedText(response)).data;
  if (!Array.isArray(rows)) throw Error('invalid-latepost-list');
  const origin = 'https://www.latepost.com';
  const entries = [];
  for (const row of rows.slice(0,3)) {
    const url = new URL(row.detail_url,origin);
    if (url.origin!==origin || !url.pathname.startsWith('/news/') || !/^\d+$/.test(String(row.id))) continue;
    const article = await fetchImpl(url.href,{redirect:'manual',signal:AbortSignal.timeout(10000)});
    if (!article.ok) throw Error('latepost-article-fetch');
    let date = '';
    const start = '<!--rss-body-'+crypto.randomUUID()+'-->';
    const end = '<!--/rss-body-->';
    const html = await boundedText(new HTMLRewriter()
      .on('.article-header-date',{text(node){date+=node.text;}})
      .on('#select-main',{element(element){
        element.prepend(start,{html:true});
        element.append(end,{html:true});
      }})
      .on('script,iframe,style',{element(element){element.remove();}})
      .on('a[href],img[src]',{element(element){
        const htmlAttr = element.tagName==='a'?'href':'src';
        try {
          const resolved = new URL(element.getAttribute(htmlAttr),url);
          if (!['https:','http:'].includes(resolved.protocol) || resolved.username || resolved.password) throw Error('unsafe');
          element.setAttribute(htmlAttr,resolved.href);
        } catch {element.removeAttribute(htmlAttr);}
      }})
      .transform(article));
    const first = html.indexOf(start);
    const last = html.indexOf(end,first+start.length);
    if (first<0 || last<0 || !row.title) throw Error('latepost-article-content');
    entries.push({id:'latepost-'+row.id,title:row.title,link:url.href,date:latepostDate(date,Date.now()),
      content:{type:'html',value:html.slice(first+start.length,last)}});
  }
  return renderAtom(entries,source.title,origin);
}
