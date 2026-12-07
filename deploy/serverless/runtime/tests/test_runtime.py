import asyncio, importlib.util, json, pathlib, tempfile, threading, time, unittest, urllib.request
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import xml.etree.ElementTree as ET
spec=importlib.util.spec_from_file_location('runtime',pathlib.Path(__file__).parents[1]/'runtime.py');r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
NS={'a':'http://www.w3.org/2005/Atom'}
def item(body='Original paragraph. '*120):return {'id':'https://example.org/original-item','title':'Public engineering example','body':body,'link':'https://example.org/original-item','published':'2026-12-01T00:00:00Z','updated':'2026-12-02T00:00:00Z'}
class TestRuntime(unittest.TestCase):
 def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.path=pathlib.Path(self.tmp.name)/'queue.sqlite3';self.q=r.Queue(self.path)
 def tearDown(self):self.q.close();self.tmp.cleanup()
 def test_fetch_fulltext_restart_bilingual_and_cross_feed_dedup(self):
  article='<article><p>'+('Public test paragraph with original details. '*80)+'</p><p><a href="https://example.org/docs">Documentation</a></p><pre><code>print("safe")\n</code></pre></article>'
  class Source(BaseHTTPRequestHandler):
   def log_message(self,*a):pass
   def do_GET(s):
    body=article.encode() if s.path=='/article' else ('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://example.org/original-item</id><title>Public engineering example</title><published>2026-12-01T00:00:00Z</published><updated>2026-12-02T00:00:00Z</updated><link href="http://127.0.0.1:'+str(s.server.server_port)+'/article"/><summary>Short summary</summary></entry></feed>').encode()
    s.send_response(200);s.end_headers();s.wfile.write(body)
  server=ThreadingHTTPServer(('127.0.0.1',0),Source);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
  try:
   parsed=r.parse_atom(r.fetch_public('http://127.0.0.1:'+str(server.server_port)+'/feed',True))[0];parsed['body']=r.markdown(r.fetch_public(parsed['link'],True).decode());self.q.ingest(parsed,size=500)
   before=ET.fromstring(self.q.render());calls=[]
   async def fake(text):calls.append(text);return '[模拟中文] '+text
   asyncio.run(self.q.work(fake,max_calls=60,max_chunks=1));self.q.close();self.q=r.Queue(self.path)
   asyncio.run(self.q.work(fake,max_calls=60,max_chunks=32));after=ET.fromstring(self.q.render());entry=after.find('a:entry',NS)
   self.assertTrue(entry.findtext('a:id',namespaces=NS)==before.findtext('a:entry/a:id',namespaces=NS));self.assertTrue(entry.findtext('a:updated',namespaces=NS)==before.findtext('a:entry/a:updated',namespaces=NS))
   content=entry.findtext('a:content',namespaces=NS);self.assertIn('译文',content);self.assertIn('原文',content);self.assertTrue('https://example.org/docs' in content);self.assertTrue('print(&quot;safe&quot;)' in content)
   used=len(calls);self.q.ingest(parsed,size=500);self.assertEqual(asyncio.run(self.q.work(fake,max_calls=60,max_chunks=32))['calls'],0)
   self.q.ingest(parsed,size=500,feed_key='other');self.assertEqual(asyncio.run(self.q.work(fake,max_calls=60,max_chunks=32))['calls'],0);self.assertEqual(len(calls),used)
   self.assertEqual(self.path.stat().st_mode&0o777,0o600)
  finally:server.shutdown();server.server_close();thread.join()
 def test_failure_and_timeout_keep_original_and_do_not_replay_uncertain(self):
  self.q.ingest(item(),size=500)
  async def unknown(text):raise TimeoutError()
  self.assertEqual(asyncio.run(self.q.work(unknown,max_chunks=32))['calls'],1);self.assertEqual(self.q.counts()['uncertain'],1)
  self.assertEqual(asyncio.run(self.q.work(r.synthetic_translate,max_chunks=32))['calls'],0)
  e=ET.fromstring(self.q.render()).find('a:entry',NS);self.assertEqual(e.findtext('a:content',namespaces=NS),item()['body'])
 def test_quota_and_oversize_keep_original(self):
  self.q.ingest(item());self.assertEqual(asyncio.run(self.q.work(r.synthetic_translate,max_calls=0))['calls'],0)
  self.q.ingest({**item(),'body':'x'*60001});self.assertEqual(asyncio.run(self.q.work(r.synthetic_translate,max_chunks=32))['calls'],0)
  self.assertEqual(len(ET.fromstring(self.q.render()).findtext('a:entry/a:content',namespaces=NS)),60001);self.assertEqual(self.q.counts()['revisions'],2)
 def test_lost_marker_fails_without_partial_output(self):
  value=item('Text '+('details '*100)+' [Documentation](https://example.org/docs)');self.q.ingest(value,size=500)
  async def broken(text):return r.MARKER.sub('', '[模拟中文] '+text)
  asyncio.run(self.q.work(broken,max_calls=60,max_chunks=32));self.assertEqual(self.q.counts().get('failed'),1)
  self.assertEqual(ET.fromstring(self.q.render()).findtext('a:entry/a:content',namespaces=NS),value['body'])
 def test_reader_does_not_wait_for_active_translation(self):
  self.q.ingest(item());entered=threading.Event();release=threading.Event()
  async def slow(text):
   entered.set()
   while not release.is_set():await asyncio.sleep(.005)
   return '[模拟中文] '+text
  worker=threading.Thread(target=lambda:asyncio.run(self.q.work(slow,timeout=3)),daemon=True);worker.start();self.assertTrue(entered.wait(2))
  outer=self
  class Reader(BaseHTTPRequestHandler):
   def log_message(self,*a):pass
   def do_GET(s):body=outer.q.render();s.send_response(200);s.end_headers();s.wfile.write(body)
  server=ThreadingHTTPServer(('127.0.0.1',0),Reader);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
  try:
   started=time.monotonic()
   with urllib.request.urlopen('http://127.0.0.1:'+str(server.server_port),timeout=1) as response:root=ET.fromstring(response.read())
   self.assertLess(time.monotonic()-started,.5);self.assertFalse(release.is_set());self.assertEqual(root.findtext('a:entry/a:content',namespaces=NS),item()['body'])
  finally:release.set();worker.join(3);server.shutdown();server.server_close();thread.join()
 def test_expired_lease_is_uncertain_and_foreign_db_is_refused(self):
  self.q.ingest(item());self.q.db.execute("UPDATE chunk SET state='running',lease=0 WHERE rowid=1")
  self.assertEqual(asyncio.run(self.q.work(r.synthetic_translate,max_chunks=32))['calls'],0);self.assertEqual(self.q.counts()['uncertain'],1)
  import sqlite3
  other=pathlib.Path(self.tmp.name)/'foreign.sqlite3';db=sqlite3.connect(other);db.execute('CREATE TABLE preserved(x)');db.close();other.chmod(0o600)
  with self.assertRaises(ValueError):r.Queue(other)
 def test_feed_identity_is_frozen_and_translation_does_not_change_dates(self):
  self.q.ingest(item(),feed_key='anthropic-news',feed_identity='https://www.anthropic.com/news')
  before=ET.fromstring(self.q.render('anthropic-news'));asyncio.run(self.q.work(r.synthetic_translate,max_calls=60,max_chunks=32));after=ET.fromstring(self.q.render('anthropic-news'))
  self.assertEqual(before.findtext('a:id',namespaces=NS),after.findtext('a:id',namespaces=NS));self.assertEqual(before.findtext('a:entry/a:published',namespaces=NS),after.findtext('a:entry/a:published',namespaces=NS))
  with self.assertRaises(ValueError):self.q.ingest(item(),feed_key='anthropic-news',feed_identity='urn:changed')
 def test_reserved_marker_source_is_retained_as_original_without_a_model_call(self):
  source=item('An article quotes [[RSS_PRIVATE_0123456789abcdef_1]] literally.');self.q.ingest(source)
  self.assertEqual(asyncio.run(self.q.work(r.synthetic_translate,max_chunks=32))['calls'],0)
  self.assertEqual(ET.fromstring(self.q.render()).findtext('a:entry/a:content',namespaces=NS),source['body'])
 def test_xhtml_body_and_relative_links_are_not_dropped(self):
  data=b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>urn:synthetic:xhtml</id><title>Example</title><updated>2026-12-01T00:00:00Z</updated><link href="https://github.com/example/article"/><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Full article body</p><a href="/example/docs">Guide</a><pre><code>print(1)</code></pre></div></content></entry></feed>'
  parsed=r.parse_atom(data);self.assertEqual(len(parsed),1);self.assertTrue('https://github.com/example/docs' in parsed[0]['body']);self.assertTrue('print(1)' in parsed[0]['body']);self.assertTrue('Full article body' in parsed[0]['body'])
if __name__=='__main__':unittest.main()
