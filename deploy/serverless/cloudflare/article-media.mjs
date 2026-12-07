import {parseFragment, serialize} from 'parse5';
import imageHosts from './image-hosts.json' with {type:'json'};

const sources = new Set(imageHosts);
const credentials = /(?:^|[_-])(?:token|secret|signature|auth|password|session)(?:$|[_-])|^(?:access.?token|auth(?:orization|token)?|api.?key|keypair|access.?key|code|jwt|sid|x-amz-.*|x-cos-.*|q-sign-.*|q-ak|sig)$/i;
const decorative = /\/(?:user_avatar|letter_avatar|avatars?|emojis?|smilies|tracking|tracking[-_]?pixel)(?:\/|[.?_-]|$)|\/(?:1x1|spacer|pixel|transparent)(?:\.[a-z]+)?$/i;
const attributes = ['data-original','data-src','data-lazy-src','data-url','src'];
const fallbackAttributes = ['srcset','data-srcset','data-sizes','data-image','data-lazy'];

export function imageUrl(value, base, {knownHost=true} = {}) {
  if (!value || /^(?:#|data:|javascript:|blob:|about:blank)/i.test(value.trim())) return null;
  try {
    const url = new URL(value,base);
    if (!['https:','http:'].includes(url.protocol) || (knownHost&&!sources.has(url.hostname)) ||
        url.username || url.password || url.port || decorative.test(url.pathname) ||
        [...url.searchParams.keys()].some(name=>credentials.test(name))) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function images(fragment, base, knownHost, clean) {
  const refs = [];
  let changed=false;
  function find(node) {
    if (node.tagName === 'img') {
      const attrs = new Map(node.attrs.map(({name,value})=>[name,value]));
      const href = attributes.map(name=>imageUrl(attrs.get(name),base,{knownHost})).find(Boolean) ??
        (attrs.get('srcset') ?? attrs.get('data-srcset') ?? '').split(',').reverse()
          .map(candidate=>imageUrl(candidate.trim().split(/\s+/,1)[0],base,{knownHost})).find(Boolean);
      if (href) refs.push({node,href});
      if (clean && !href && ![...attributes,...fallbackAttributes].some(name=>attrs.get(name)?.trim())) {
        const parent=node.parentNode;
        const hasPictureSource=parent?.tagName==='picture' && parent.childNodes.some(child=>
          child.tagName==='source' && child.attrs.some(attr=>attr.name==='srcset' && attr.value.trim()));
        if (!hasPictureSource) {
          const alt=attrs.get('alt')?.trim();
          parent.childNodes=parent.childNodes.flatMap(child=>child!==node ? [child] :
            alt ? [{nodeName:'#text',value:alt,parentNode:parent}] : []);
          changed=true;
        }
      }
    }
    for (const child of node.childNodes ?? []) find(child);
  }
  find(fragment);
  return {refs,changed};
}

function imageFields(entries, homepage, knownHost, clean=false) {
  const result = [];
  for (const entry of entries) {
    const links = Array.isArray(entry.link) ? entry.link : [entry.link];
    const base = links.find(link=>link?.['@_href'] && (!link['@_rel'] || link['@_rel']==='alternate'))?.['@_href'] ?? homepage;
    for (const field of ['content','summary']) {
      const content = entry[field];
      const html = typeof content==='string' ? content : content?.['#text'];
      if (typeof html!=='string' || !/<img\b/i.test(html)) continue;
      const fragment = parseFragment(html);
      const {refs,changed}=images(fragment,base,knownHost,clean);
      if (refs.length||changed) result.push({entry,field,fragment,refs,changed});
    }
  }
  return result;
}

export function referencedMedia(entries, homepage) {
  return new Set(imageFields(entries,homepage,true).flatMap(field=>field.refs.map(ref=>ref.href)));
}

export async function rewriteArticleMedia(pipeline, entries, homepage, publicOrigin) {
  const origin = new URL(publicOrigin);
  if (origin.protocol!=='https:' || origin.href!==origin.origin+'/') throw Error('invalid-cos-public-origin');
  const fields = imageFields(entries,homepage,false,true);
  const urls = [...new Set(fields.flatMap(field=>field.refs.map(ref=>ref.href)))];
  const rows = urls.length ? await pipeline.sql(
    `SELECT m.url,m.object_key FROM json_each(?) AS urls
     CROSS JOIN dp_media m ON m.url=urls.value
     WHERE m.state='done'`,
    JSON.stringify(urls)) : [];
  const keys = new Map(rows.map(row=>[row.url,row.object_key]));
  let changed = false;
  for (const {entry,field,fragment,refs,changed:cleaned} of fields) {
    let replaced = cleaned;
    for (const {node,href} of refs) {
      const key = keys.get(href);
      if (!/^feeds\/media\/[a-f0-9]{64}\.[a-z]{3,4}$/.test(key ?? '')) {
        if (!node.attrs.some(attr=>attr.name==='src' && attr.value.trim())) {
          node.attrs=node.attrs.filter(attr=>attr.name!=='src');
          node.attrs.push({name:'src',value:href});
          replaced=true;
        }
        continue;
      }
      node.attrs = node.attrs.filter(({name})=>!attributes.includes(name) && !fallbackAttributes.includes(name));
      node.attrs.push({name:'src',value:new URL(key,origin).href});
      const parent = node.parentNode;
      if (parent?.tagName === 'picture') parent.childNodes=parent.childNodes.filter(child=>child.tagName!=='source');
      replaced = true;
    }
    if (replaced) {
      changed = true;
      const html = serialize(fragment);
      if (typeof entry[field]==='string') entry[field]=html;
      else entry[field]['#text']=html;
    }
  }
  return changed;
}
