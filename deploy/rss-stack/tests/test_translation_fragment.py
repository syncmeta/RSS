"""Reeder must receive one continuous fragment after chunked translation."""
import sys
from pathlib import Path
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'rssbox-patches'))
from translation_integrity import html_fragment, translation_error


class FragmentTests(unittest.TestCase):
    def test_actual_cut_point_preserves_following_chunks(self):
        source = ('<html><body><p>前言</p><blockquote>'
                  '<p>“我将无我 不负人民”。</p></blockquote></body></html>'
                  '</blockquote><p>我在四月寫道</p><html><p>農村與農業議題</p></html>')
        fragment = html_fragment(source)
        self.assertEqual(fragment, '<p>前言</p><blockquote><p>“我将无我 不负人民”。</p>'
                         '</blockquote></blockquote><p>我在四月寫道</p><p>農村與農業議題</p>')
        self.assertNotIn('</html>', fragment)
        self.assertNotIn('</body>', fragment)
        self.assertEqual(html_fragment(fragment), fragment)

    def test_media_attributes_and_literal_code_are_unchanged(self):
        body = ('<p title="a > b">文字</p>\n<img src="a?x=1&amp;y=2">'
                '<pre>&lt;/html&gt;</pre><!-- <body> example -->')
        self.assertEqual(html_fragment('<!DOCTYPE html><HTML lang="zh"><BODY>'+body+'</BODY></HTML>'), body)

    def test_validation_rejects_saved_document_wrappers(self):
        self.assertEqual(translation_error('<p>Hello</p>', '<html><body><p>你好</p></body></html>'),
                         'document wrappers in translation')
        self.assertIsNone(translation_error('<p>Hello</p>', '<p>你好</p>'))

    def test_fragment_is_unchanged(self):
        self.assertEqual(html_fragment('<p>已完整</p>'), '<p>已完整</p>')
