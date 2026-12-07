import { XMLBuilder } from 'fast-xml-parser';
import { hash, parseAtom } from './pipeline.mjs';
import { rewriteArticleMedia } from './article-media.mjs';

const builder = new XMLBuilder({ignoreAttributes:false, suppressEmptyNode:true});
const projectedLimits = {maxBytes:3*1024*1024,maxEntries:125};
const historyIo = {...projectedLimits,timeoutMs:30000};
const entriesOf = root => Array.isArray(root.entry) ? root.entry : root.entry ? [root.entry] : [];
const linksOf = root => Array.isArray(root.link) ? root.link : root.link ? [root.link] : [];
const render = root => '<?xml version="1.0" encoding="UTF-8"?>' + builder.build({feed:root});

async function publicationStep(code, operation) {
  try {
    return await operation();
  } catch (error) {
    throw Error(code,{cause:error});
  }
}

async function archivedText(pipeline,archive,key,options) {
  try {
    const text=await pipeline.get(key);
    if ('o/'+await hash(text)===key) return text;
  } catch {}
  return (await archive.verify(key,options)).text;
}

function articleLink(entry) {
  const links = Array.isArray(entry.link) ? entry.link : [entry.link];
  const href = links.find(link=>link?.['@_href'] && (!link['@_rel']||link['@_rel']==='alternate'))?.['@_href'];
  if (!href) return null;
  try {
    const url = new URL(href);
    for (const name of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|ref|source|referrer|smid|campaign_id|emc|partner|access_token|token|key)$/i.test(name)) {
        url.searchParams.delete(name);
      }
    }
    url.searchParams.sort();
    const host = url.hostname.replace(/^www\./,'').replace(/^twitter\.com$/,'x.com');
    return host+url.pathname.replace(/\/$/,'')+url.search;
  } catch {
    return null;
  }
}

function appendHistory(root, old) {
  const current = entriesOf(root);
  const ids = new Set(current.map(entry=>entry.id));
  const links = new Set(current.map(articleLink).filter(Boolean));
  const additional = entriesOf(old).filter(entry=>{
    const link = articleLink(entry);
    if (ids.has(entry.id) || (link && links.has(link))) return false;
    ids.add(entry.id);
    if (link) links.add(link);
    return true;
  });
  root.entry = [...current,...additional];
}

function applyFeedMetadata(root, {homepage,icon,logo,title,iconPage}) {
  if (title) root.title = title;
  const links = linksOf(root);
  let alternate = links.find(link => link?.['@_href'] && (!link['@_rel'] || link['@_rel'] === 'alternate'));
  if (!alternate) {
    alternate = {'@_rel':'alternate'};
    links.unshift(alternate);
  }
  alternate['@_href'] = iconPage ?? homepage;
  root.link = links;
  if (iconPage) {
    alternate['@_type'] = 'text/html';
    delete root.icon;
    delete root.logo;
    // Reeder uses the alternate link's domain when an entry has no byline.
    if (typeof root.title==='string' && root.title.trim()) {
      for (const entry of entriesOf(root)) entry.author ||= {name:root.title};
    }
    return;
  }
  if (icon) root.icon = icon;
  if (logo) root.logo = logo;
}

export async function publishNextFeed(pipeline, archive, sourceModes, {reserve, artwork, mediaOrigin, publicOrigin} = {}) {
  const media=typeof mediaOrigin==='string' && mediaOrigin.length>0;
  const [feed] = await pipeline.sql(`
    WITH candidates AS (
    SELECT f.handle, f.source_ref, f.head, f.token_hash, s.body_key, json_extract(?, '$.' || json_quote(f.source_ref)) AS mode,
      p.head AS published_head, p.capability, p.attempted_ms, p.checked_head,
      p.translation_count AS checked_count, p.object_key, p.history_key AS published_history, h.body_key AS history_key,
      COALESCE(p.translation_epoch,0) AS translation_epoch, p.checked_translation_epoch AS checked_epoch,
      COALESCE(p.media_epoch,0) AS media_epoch, COALESCE(p.checked_media_epoch,0) AS checked_media_epoch,
      a.object_key AS archived_source
    FROM dp_feed f
    JOIN dp_snapshot s ON s.id=f.head AND s.feed=f.handle
    LEFT JOIN dp_archive a ON a.object_key=s.body_key AND a.state='done'
    LEFT JOIN dp_publication p ON p.feed=f.handle
    LEFT JOIN dp_history h ON h.feed=f.handle
    WHERE f.enabled=1 AND f.restore_session IS NULL
    )
    SELECT * FROM candidates
    WHERE (mode='translate' OR (mode='original' AND archived_source IS NOT NULL))
      AND (history_key IS NOT published_history OR (? AND media_epoch IS NOT checked_media_epoch)
      OR (mode='original' AND (published_head IS NOT head OR capability IS NOT token_hash))
      OR (mode='translate' AND (checked_head IS NOT head OR checked_count IS NULL OR checked_epoch IS NOT translation_epoch
        OR (published_head IS NOT NULL AND capability IS NOT token_hash))))
    ORDER BY COALESCE(attempted_ms,0), handle
    LIMIT 1`,JSON.stringify(sourceModes),media ? 1 : 0);
  if (!feed) return {publication:'idle'};
  if (reserve && !await reserve()) return {publication:'capped',capped:true};

  await pipeline.sql(`
    INSERT INTO dp_publication(feed,attempted_ms) VALUES (?,?)
    ON CONFLICT(feed) DO UPDATE SET attempted_ms=excluded.attempted_ms`,
    feed.handle,pipeline.now());

  const needsTranslation = feed.mode === 'translate';
  const options = feed.history_key ? historyIo : projectedLimits;
  let objectKey = feed.body_key;
  let translationCount = null;
  let body = await publicationStep('publication-source-read',async () =>
    needsTranslation ? pipeline.get(feed.body_key) : archivedText(pipeline,archive,feed.body_key,{timeoutMs:options.timeoutMs}));
  let atom;
  if (needsTranslation) {
    if ('o/'+await hash(body)!==feed.body_key) throw Error('publication-source-integrity');
    const {root,items} = parseAtom(body);
    const hashes = await Promise.all(items.map(item => hash(item.json)));
    const translations = await pipeline.sql(`
      SELECT t.content_hash,t.output_key FROM json_each(?) AS hashes
      CROSS JOIN dp_translation t ON t.content_hash=hashes.value
      CROSS JOIN dp_archive a ON a.object_key=t.output_key AND a.state='done'`,
      JSON.stringify([...new Set(hashes)]));
    const outputKeys = new Map(translations.map(row => [row.content_hash,row.output_key]));
    translationCount = outputKeys.size;
    const previous = new Map();
    if (feed.object_key && feed.checked_count !== null) {
      const text = await publicationStep('publication-previous-read',() => archivedText(pipeline,archive,feed.object_key,options));
      const {root} = parseAtom(text,projectedLimits);
      for (const entry of entriesOf(root)) previous.set(entry.id,entry);
    }
    const entries = entriesOf(root);
    const translatedEntries = [];
    for (const [index, entry] of entries.entries()) {
      const key = outputKeys.get(hashes[index]);
      if (!key) {
        const prior = previous.get(entry.id);
        if (prior) {
          if (entry.author) prior.author = entry.author;
          translatedEntries.push(prior);
        }
        continue;
      }
      const text = await archivedText(pipeline,archive,key);
      const translated = JSON.parse(text);
      if (translated.source !== hashes[index] || typeof translated.title !== 'string' ||
          typeof translated.text !== 'string') throw Error('publication-translation-integrity');
      entry.title = translated.title;
      entry.content = {'@_type':translated.format==='html' ? 'html' : 'text','#text':translated.text};
      delete entry.summary;
      translatedEntries.push(entry);
    }
    if (!translatedEntries.length && feed.object_key && (feed.capability !== feed.token_hash || feed.history_key)) {
      translatedEntries.push(...previous.values());
    }
    if (!translatedEntries.length && !feed.history_key) {
      await pipeline.sql('UPDATE dp_publication SET checked_head=?,translation_count=?,checked_translation_epoch=?,checked_media_epoch=? WHERE feed=?',
        feed.head,translationCount,feed.translation_epoch,feed.media_epoch,feed.handle);
      return {publication:'waiting-translation'};
    }
    root.entry = translatedEntries;
    atom = root;
  }

  if (feed.history_key) {
    atom ??= parseAtom(body).root;
    const text = await publicationStep('publication-history-read',() => archivedText(pipeline,archive,feed.history_key,historyIo));
    let old;
    try {
      old = parseAtom(text).root;
    } catch {
      throw Error('publication-history-integrity');
    }
    appendHistory(atom,old);
  }
  const feedArtwork = artwork?.[feed.source_ref];
  if (feedArtwork) {
    atom ??= parseAtom(body,projectedLimits).root;
    applyFeedMetadata(atom,feedArtwork);
  }
  if (media) {
    const parsed=atom ?? parseAtom(body,projectedLimits).root;
    if (await rewriteArticleMedia(pipeline,entriesOf(parsed),feedArtwork?.homepage,mediaOrigin)) atom=parsed;
  }
  // Keep reader capabilities out of the content-addressed archive and its backups.
  if (publicOrigin) atom ??= parseAtom(body,projectedLimits).root;
  if (atom) {
    const links=linksOf(atom).filter(link=>link['@_rel']!=='self');
    if (links.length) atom.link=links;
    else delete atom.link;
  }
  if (atom) {
    try {
      body = render(atom);
      parseAtom(body,projectedLimits);
    } catch {
      throw Error('publication-projection-parse');
    }
    objectKey = 'o/' + await hash(body);
    if (objectKey !== feed.object_key) {
      await publicationStep('publication-archive-write',async()=>{
        await pipeline.put(objectKey,body);
        await pipeline.sql('INSERT OR IGNORE INTO dp_archive(object_key,sha256) VALUES(?,?)',objectKey,objectKey.slice(2));
      });
    }
  }

  const [current] = await pipeline.sql(`
    SELECT 1 FROM dp_feed WHERE handle=? AND head=? AND token_hash=?
      AND enabled=1 AND restore_session IS NULL
      AND (SELECT body_key FROM dp_history WHERE feed=dp_feed.handle) IS ?
      AND (SELECT translation_epoch FROM dp_publication WHERE feed=dp_feed.handle)=?
      AND (?=0 OR (SELECT media_epoch FROM dp_publication WHERE feed=dp_feed.handle)=?)`,
    feed.handle,feed.head,feed.token_hash,feed.history_key,feed.translation_epoch,media ? 1 : 0,feed.media_epoch);
  if (!current) return {publication:'superseded'};
  if (objectKey !== feed.object_key || feed.capability !== feed.token_hash) {
    let visible=body;
    if (publicOrigin) {
      const origin=new URL(publicOrigin);
      if (origin.protocol!=='https:' || origin.href!==origin.origin+'/') throw Error('publication-origin');
      const href=new URL('feeds/'+feed.token_hash+'.atom',origin).href;
      visible=render({...atom,link:[...linksOf(atom),{'@_rel':'self','@_type':'application/atom+xml','@_href':href}]});
    }
    await publicationStep('publication-feed-write',() => archive.publishFeed(feed.token_hash,visible,options));
  }
  await pipeline.sql('UPDATE dp_publication SET head=?,capability=?,checked_head=?,translation_count=?,object_key=?,history_key=?,checked_translation_epoch=?,checked_media_epoch=? WHERE feed=?',
    feed.head,feed.token_hash,feed.head,translationCount,objectKey,feed.history_key,feed.translation_epoch,feed.media_epoch,feed.handle);
  return {publication:'published'};
}
