// Fixed public listings, using the selectors in pinned official RSSHub routes.
import {enrichEngineering} from './anthropic-fulltext.mjs';
const ORIGIN = 'https://www.anthropic.com';
const SOURCES = {
  'anthropic-news': {path: '/news', title: 'Anthropic News', row: '[data-listing-row]', link: 'a[class$="_title-link"]'},
  'anthropic-engineering': {path: '/engineering', title: 'Anthropic Engineering', row: 'article[data-listing-row]', link: 'a[class$="_metaTitleLink"]'},
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const clean = s => s.replace(/\s+/g, ' ').trim();
export function anthropicSource(key) {return SOURCES[key] || null;}
export async function anthropicAtom(key, options={}) {
  const config = SOURCES[key];
  const upstream = options.upstreamResponse ?? await fetch(ORIGIN + config.path, {redirect: 'manual', headers: {'Accept':'text/html','User-Agent':'RSSPersonalNative/1.0'}, signal: AbortSignal.timeout(15000)});
  if (upstream.status !== 200 || !upstream.body) throw new Error('listing-unavailable');
  const rows = []; let current = null;
  const rewritten = new HTMLRewriter()
    .on(config.row, {element() {current = {title:'', date:'', text:'', href:''}; rows.push(current);}})
    .on(config.row, {text(t) {if (current && rows.length <= 30) current.text += t.text;}})
    .on(config.row + ' ' + config.link, {
      element(e) {if (current && rows.length <= 30) current.href = e.getAttribute('href') || '';},
      text(t) {if (current && rows.length <= 30) current.title += t.text;},
    })
    .on(config.row + ' time', {text(t) {if (current && rows.length <= 30) current.date += t.text;}})
    .transform(upstream);
  const reader = rewritten.body.getReader(); let size = 0;
  try {
    for (;;) {const {done,value} = await reader.read(); if (done) break; size += value.length; if (size > 3 * 1024 * 1024) {await reader.cancel(); throw new Error('listing-too-large');}}
  } finally {reader.releaseLock();}
  let items = []; const seen = new Set();
  for (const row of rows) {
    if (items.length >= 10) break;
    let link; try {link = new URL(row.href, ORIGIN);} catch {continue;}
    const title = clean(row.title); const timestamp = Date.parse(clean(row.date));
    const articlePath = link.pathname.startsWith(config.path + '/') || (key === 'anthropic-engineering' && link.pathname.startsWith('/research/'));
    if (!title || !Number.isFinite(timestamp) || link.origin !== ORIGIN || !articlePath || link.search || link.hash || seen.has(link.href)) continue;
    seen.add(link.href);
    items.push({title, link:link.href, date:new Date(timestamp).toISOString(), summary:clean(row.text).slice(0,2000)});
  }
  if (!items.length) throw new Error('listing-no-items');
  items.sort((a,b) => b.date.localeCompare(a.date) || a.link.localeCompare(b.link));
  if(key==='anthropic-engineering'&&options.fullText!==false)items=await enrichEngineering(items,options);
  const updated = items[0].date;
  const body = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom"><id>' + ORIGIN + config.path + '</id><title>' + esc(config.title) + '</title><author><name>Anthropic</name><uri>' + ORIGIN + '</uri></author><updated>' + updated + '</updated><link href="' + ORIGIN + config.path + '"/>' +
    items.map(item => '<entry><id>' + esc(item.link) + '</id><title>' + esc(item.title) + '</title><updated>' + item.date + '</updated><published>' + item.date + '</published><link href="' + esc(item.link) + '"/><summary type="text">' + esc(item.summary) + '</summary>' + (item.content?'<content type="text">'+esc(item.content)+'</content>':'') + '</entry>').join('') + '</feed>';
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body)))].map(x=>x.toString(16).padStart(2,'0')).join('');
  return new Response(body, {headers:{'content-type':'application/atom+xml; charset=utf-8','cache-control':'public, max-age=120',etag:'"'+hash+'"','last-modified':new Date(updated).toUTCString(),'x-rss-fulltext-count':String(items.filter(x=>x.content).length)}});
}
