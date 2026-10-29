"""Exercise the shared Atom publisher for original and translated feeds."""
import ast
from pathlib import Path
from types import SimpleNamespace as NS
import sys
import unittest
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'rssbox-patches'))
from translation_integrity import html_fragment

class PublicationTests(unittest.TestCase):
    def publish(self,kind,translated=None,ai_summary=None,display=1):
        tree=ast.parse((ROOT/'rssbox-patches/cache.py').read_text())
        method=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='_add_atom_entry')
        env=dict(html_fragment=html_fragment,
                 timezone=NS(now=lambda:'now'),
                 set_translation_display=lambda original,translation,mode,*args:translation if mode==0 else translation+'<hr>'+original,
                 mistune=NS(html=lambda text:'<html><body><p>'+text+'</p></body></html>'))
        exec(compile(ast.Module(body=[method],type_ignores=[]),'<publisher>','exec'),env)
        captured={}
        class Item:
            def __getattr__(self,name):
                return lambda value=None,**kwargs:captured.update({name:value})
        entry=NS(pubdate='published',updated='updated',original_summary='<html><body>summary</body></html>',
                 original_title='title',original_content='<html><body><p>Original</p><img src="x"></body></html>',
                 translated_title=None,translated_content=translated,ai_summary=ai_summary,
                 feed=NS(translation_display=display),link='https://example.org',author='author',guid='existing-guid',enclosures_xml=None)
        env['_add_atom_entry'](NS(add_entry=lambda:Item()),entry,kind)
        return captured

    def test_original_content_and_summary_are_fragments(self):
        result=self.publish('o')
        self.assertEqual(result['content'],'<p>Original</p><img src="x">')
        self.assertEqual(result['summary'],'summary')
        self.assertEqual(result['id'],'existing-guid')
        self.assertEqual(result['pubDate'],'published')

    def test_legacy_translation_and_summary_cannot_cut_off_later_sections(self):
        translated='<html><body><p>前半</p></body></html><html><body><p>後半</p></body></html>'
        result=self.publish('t',translated,ai_summary='摘要')
        for field in ['content','summary']:
            self.assertNotIn('<html',result[field])
            self.assertNotIn('</body',result[field])
            self.assertIn('<p>後半</p>',result[field])
            self.assertIn('<p>Original</p>',result[field])
            self.assertIn('<img src="x">',result[field])
            self.assertIn('<p>摘要</p>',result[field])

    def test_translation_only_mode_is_also_fragment_safe(self):
        result=self.publish('t','<html><body><p>譯文</p></body></html>',display=0)
        self.assertEqual(result['content'],'<p>譯文</p>')
