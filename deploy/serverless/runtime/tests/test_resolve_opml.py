import importlib.util,json,pathlib,tempfile,subprocess,sys,unittest
P=pathlib.Path(__file__).parents[1]/'resolve_opml_offline.py';s=importlib.util.spec_from_file_location('resolve',P);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
HOSTS={'legacy-box.example.invalid':'rssbox','legacy-hub.example.invalid':'rsshub'}
def sample(key='synthetic-old-key'):
 return ('<opml><body><outline text="Synthetic folder"><outline text="A" xmlUrl="https://legacy-hub.example.invalid/anthropic/engineering?key='+key+'&amp;fulltext=1"/><outline text="B" xmlUrl="https://legacy-box.example.invalid/rss/synthetic-capability/"/><outline text="C" xmlUrl="https://legacy-hub.example.invalid/anthropic/news?key='+key+'&amp;filter=synthetic"/></outline></body></opml>').encode()
class TestResolve(unittest.TestCase):
 def test_strip_old_auth_preserve_categories_preferences_and_stable_handles(self):
  a=m.resolve(sample(),b'synthetic-local-salt',namespaces=['anthropic'],legacy_hosts=HOSTS);b=m.resolve(sample('rotated-old-key'),b'synthetic-local-salt',namespaces=['anthropic'],legacy_hosts=HOSTS)
  self.assertEqual(len(a),3);self.assertEqual(a[0]['category_path'],['Synthetic folder']);self.assertIs(a[0]['fulltext'],True);self.assertEqual(a[0]['source_key'],'anthropic-engineering');self.assertEqual(a[1]['legacy_kind'],'rss');self.assertEqual(a[2]['state'],'query-semantics-review')
  self.assertTrue(all(x['new_resource_handle']==y['new_resource_handle'] for x,y in zip(a,b)));self.assertFalse('synthetic-old-key' in json.dumps(a));self.assertFalse('synthetic-capability/' in json.dumps(a))
 def test_cli_outputs_private_inventory_and_blocks_unreviewed_options(self):
  with tempfile.TemporaryDirectory() as d:
   source=pathlib.Path(d)/'input.opml';source.write_bytes(sample());dest=pathlib.Path(d)/'output'
   run=subprocess.run([sys.executable,str(P),'--opml',str(source),'--output-dir',str(dest),'--expect-items','3','--rssbox-host','legacy-box.example.invalid','--rsshub-host','legacy-hub.example.invalid'],capture_output=True,text=True)
   self.assertEqual(run.returncode,0);receipt=json.loads(run.stdout);self.assertEqual(receipt['items'],3);self.assertEqual(receipt['live_adapter_matches'],1)
   rows=json.loads((dest/'inventory.private.json').read_text());self.assertIsNone(rows[2]['source_key']);self.assertEqual((dest/'resolved.private.json').stat().st_mode&0o777,0o600);self.assertEqual(dest.stat().st_mode&0o777,0o700);self.assertFalse('synthetic-old-key' in ''.join(p.read_text() for p in dest.glob('*.json')))
 def test_dtd_is_rejected_without_network(self):
  with self.assertRaises(ValueError):m.resolve(b'<!DOCTYPE x><opml/>',b'synthetic')
 def test_secret_or_legacy_address_in_display_label_aborts_without_copying_it(self):
  for label in ('synthetic-old-key','https://legacy-box.example.invalid/rss/synthetic-capability/'):
   with self.assertRaises(ValueError):m.resolve(sample().replace(b'text="A"',('text="'+label+'"').encode()),b'synthetic-salt',legacy_hosts=HOSTS)
if __name__=='__main__':unittest.main()
