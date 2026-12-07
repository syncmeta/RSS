import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from codex_translate import CodexTranslator
from worker_bridge import build_result


class CodexTranslateTest(unittest.TestCase):
    def test_bridge_preserves_link_without_sending_credentials_to_codex(self):
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / 'codex'
            fake.write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
assert args[-1] == '-'
assert 'approval_policy="never"' in args
for feature in ('shell_tool', 'apps', 'plugins'):
    assert args[args.index(feature) - 1] == '--disable'
assert '--ephemeral' in args
assert 'OPENAI_API_KEY' not in os.environ
assert 'COS_SECRET_KEY' not in os.environ
assert 'https://example.com' not in sys.argv
prompt = sys.stdin.read()
source = json.loads(prompt.split('\\n', 1)[1])['source_text']
assert 'https://example.com' not in source
pathlib.Path(args[args.index('--output-last-message') + 1]).write_text('译：' + source)
''', encoding='utf-8')
            fake.chmod(0o700)
            job = {
                'source': {'title': 'Headline', 'content': 'Text https://example.com/article'},
                'contentHash': 'digest', 'lease': 'lease',
            }
            with patch.dict(os.environ, {'OPENAI_API_KEY': 'synthetic', 'COS_SECRET_KEY': 'synthetic'}):
                result = build_result(job, CodexTranslator(str(fake)))
        self.assertEqual(result['title'], '译：Headline')
        self.assertEqual(result['text'], '译：Text https://example.com/article')
        self.assertEqual(result['contentHash'], job['contentHash'])

    def test_nonzero_exit_never_returns_provider_output(self):
        with self.assertRaisesRegex(RuntimeError, '^codex-translation-failed$'):
            CodexTranslator('/bin/false')('Text')
