import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from worker_bridge import ResultJournal, work_once


class BridgeTest(unittest.TestCase):
    def test_lost_result_receipt_does_not_repeat_model_call(self):
        class MockBridge:
            calls = []

            def call(self, message):
                self.calls.append(message)
                if message['op'] == 'claim':
                    return {'contentHash': 'a'*64, 'lease': 'opaque', 'source': {
                        'title': 'An example', 'content': 'Read [example](https://example.com).'}}
                if len(self.calls) == 2:
                    raise TimeoutError('mock delivery timeout')
                return {'accepted': True}

        models = []

        def translate(text):
            models.append(text)
            return '模拟译文 ' + text

        with tempfile.TemporaryDirectory() as directory:
            journal_file = pathlib.Path(directory) / 'receipt.sqlite3'
            bridge = MockBridge()
            with self.assertRaises(TimeoutError):
                work_once(bridge, translate, ResultJournal(journal_file))
            self.assertEqual(len(models), 2)
            self.assertEqual(work_once(bridge, translate, ResultJournal(journal_file)), 'archived-queue')
            self.assertEqual(len(models), 2)
            self.assertEqual(bridge.calls[1], bridge.calls[2])
            self.assertIn('[example](https://example.com)', bridge.calls[2]['text'])
            self.assertIsNone(ResultJournal(journal_file).get())
