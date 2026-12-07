import {createHash,randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {prefixPolicy} from './credentials.mjs';
import defaultArtwork from './feed-artwork.json' with {type:'json'};

const [configPath,directory,...selected]=process.argv.slice(2);
if (!configPath||!directory) throw new Error('用法：node bootstrap.mjs <配置文件> <新建的私有输出目录> [新增源标识...]');
const config=JSON.parse(await readFile(configPath,'utf8'));
const vars=config.vars;
const origin=new URL(vars.COS_PUBLIC_ORIGIN);
if (origin.protocol!=='https:' || origin.href!==origin.origin+'/') throw new Error('COS_PUBLIC_ORIGIN 必须是 HTTPS 站点根地址');
const sources=vars.PUBLISH_SOURCES??{};
if (selected.some(ref=>!Object.hasOwn(sources,ref))) throw new Error('所选订阅不在 PUBLISH_SOURCES 中');
const configured=(selected.length?[...new Set(selected)]:Object.keys(sources)).map(ref=>[ref,sources[ref]]);
if (!configured.length) throw new Error('至少要配置一个订阅');

const policy=prefixPolicy({
  appid:vars.COS_APPID,bucket:vars.COS_BUCKET,prefix:vars.COS_PREFIX,publishFeeds:true
});
const scope=createHash('sha256').update(JSON.stringify(policy)).digest('hex');
const statements=[];
const outlines=[];
const xml=value=>String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[ch]);

for (const [ref,mode] of configured) {
  if (!/^(?:hub|publisher)-[a-z0-9-]+$/.test(ref)||!['original','translate'].includes(mode))
    throw new Error('订阅标识或发布模式无效');
  const handle=randomBytes(16).toString('hex');
  const capability=randomBytes(32).toString('hex');
  const artwork=vars.PUBLISH_ARTWORK?.[ref]??defaultArtwork[ref];
  const label=artwork?.title??vars.PUBLISHER_SOURCES?.[ref]?.title??ref;
  statements.push("INSERT INTO dp_feed(handle,source_ref,token_hash,enabled) VALUES ('"+handle+"','"+ref+"','"+capability+"',1);");
  outlines.push('    <outline type="rss" text="'+xml(label)+'" title="'+xml(label)+'" xmlUrl="'
    +xml(new URL('feeds/'+capability+'.atom',origin).href)+'"'
    +(artwork?.homepage?' htmlUrl="'+xml(artwork.homepage)+'"':'')+' />');
}
statements.push("INSERT OR IGNORE INTO dp_control(role,paused) VALUES ('fetch',0),('archive',0),('publication',0),('backup',0);");

const output=resolve(directory);
await mkdir(output,{mode:0o700});
const write=(name,content)=>writeFile(resolve(output,name),content,{mode:0o600,flag:'wx'});
const readPolicy={version:'2.0',statement:[{
  effect:'allow',principal:{qcs:['*']},action:['name/cos:GetObject','name/cos:HeadObject'],
  resource:['qcs::cos:ap-guangzhou:uid/'+vars.COS_APPID+':'+vars.COS_BUCKET+'/feeds/*'],
}]};
const camPolicy={...policy,statement:policy.statement.map(entry=>({...entry,action:entry.action.map(action=>'name/'+action)}))};
await Promise.all([
  write('register.sql',statements.join('\n')+'\n'),
  write('subscriptions.private.opml','<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>RSS</title></head>\n  <body>\n'+outlines.join('\n')+'\n  </body>\n</opml>\n'),
  write('cos-publisher-policy.json',JSON.stringify(camPolicy,null,2)+'\n'),
  write('cos-feed-read-policy.json',JSON.stringify(readPolicy,null,2)+'\n'),
]);
console.log('COS_SCOPE_SHA256:',scope);
console.log('已在私有输出目录生成登记 SQL、OPML 和 COS 策略。');
