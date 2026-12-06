import assert from 'node:assert/strict';
import {test} from 'node:test';
import {XMLParser} from 'fast-xml-parser';
import {readNewsletter,receiveNewsletter} from './newsletters.mjs';

test('configured email routes produce an internal RSS feed with stable message IDs',async()=>{
  const values=new Map();
  const kv={
    async put(key,value) { values.set(key,JSON.parse(value)); },
    async get(key) { return values.get(key); },
    async list({prefix}) { return {keys:[...values.keys()].filter(key=>key.startsWith(prefix)).map(name=>({name}))}; },
  };
  const source={mailbox:'sample',mailTo:'sample@example.com',title:'Sample mail',id:'urn:personal-rss:sample'};
  const env={NEWSLETTER_ITEMS:kv,PUBLISHER_PRIVATE_SOURCES:JSON.stringify({sample:source})};
  const date='Thu, 03 Dec 2026 12:00:00 GMT';
  const message=`Date: ${date}\r\nSubject: A & B\r\nMessage-ID: <sample@example.com>\r\nContent-Type: text/html\r\n\r\n<p>Hello</p>`;
  const send=to=>receiveNewsletter({to,from:'from@example.com',headers:new Headers({date}),raw:new Response(message).body,
    rawSize:message.length,setReject(){assert.equal(to,'other@example.com');}},env);
  await send('other@example.com');
  await send(source.mailTo);
  await send(source.mailTo);
  assert.equal(values.size,1);
  const response=await readNewsletter(kv,source);
  const rss=new XMLParser({ignoreAttributes:false}).parse(await response.text()).rss;
  assert.equal(rss.channel.item.guid['#text'],'2026-12-03T12:00:00.000ZA & B');
  assert.equal(rss.channel.item.description,'<p>Hello</p>');
});
