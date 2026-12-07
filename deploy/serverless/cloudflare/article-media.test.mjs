import test from 'node:test';
import assert from 'node:assert/strict';
import {imageUrl, referencedMedia, rewriteArticleMedia} from './article-media.mjs';

test('rewrite only archived article images and retain original article identity and links',async()=>{
  const image='https://cdn3.ldstatic.com/original/photo.png';
  const other='https://cdn3.ldstatic.com/original/missing.png';
  const key='feeds/media/'+'a'.repeat(64)+'.png';
  const article={
    id:'urn:sample',
    link:{'@_href':'https://linux.do/t/topic/1'},
    content:{'@_type':'html','#text':
      '<p><a href="https://linux.do/t/topic/2">正文</a></p>'+
      '<picture><source srcset="https://cdn3.ldstatic.com/other.jpg 2x">'+
      '<img data-src="'+image+'" src="data:image/gif;base64,AA" alt="图"></picture>'+
      '<img data-src="'+other+'"><img alt="Image caption"><img width="10">'},
  };
  assert.deepEqual([...referencedMedia([article])],[image,other]);
  assert.equal(imageUrl('https://cdn3.ldstatic.com/a.png?access_token=private'),null);
  assert.equal(imageUrl('https://127.0.0.1/a.png'),null);
  const pipeline={sql:async(sql,params)=>{
    assert.match(sql,/state='done'/);
    assert.deepEqual(JSON.parse(params),[image,other]);
    return [{url:image,object_key:key}];
  }};
  assert.equal(await rewriteArticleMedia(pipeline,[article],undefined,'https://feeds.example.com'),true);
  assert.equal(article.id,'urn:sample');
  assert.equal(article.link['@_href'],'https://linux.do/t/topic/1');
  const html=article.content['#text'];
  assert.ok(html.includes('src="https://feeds.example.com/'+key+'"'));
  assert.ok(html.includes('src="'+other+'"'));
  assert.ok(html.includes('href="https://linux.do/t/topic/2"'));
  assert.ok(!html.includes('<source'));
  assert.equal((html.match(/<img\b/g) ?? []).length,2);
  assert.ok(html.includes('Image caption'));
  assert.ok(!html.includes('data-src="'+image+'"'));
});
