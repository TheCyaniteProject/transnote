import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from download_model import install_model


def complete_download(**options):
    folder = Path(options['local_dir'])
    for name in ('config.json', 'tokenizer.json'): (folder / name).write_text('{}')
    (folder / 'model.bin').write_bytes(b'model')
    (folder / 'vocabulary.txt').write_text('word')


class DownloadTests(unittest.TestCase):
    def test_complete_download_installs_atomically(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(install_model(folder, 'test-model', 'owner/repository', downloader=complete_download))
            self.assertEqual(target, Path(folder) / 'test-model')
            self.assertTrue((target / 'model.bin').is_file())
            self.assertFalse((Path(folder) / '.downloads/test-model').exists())
            with self.assertRaisesRegex(ValueError, 'already exists'):
                install_model(folder, 'test-model', 'owner/repository', downloader=complete_download)

    def test_failed_download_stays_hidden_and_can_resume(self):
        with tempfile.TemporaryDirectory() as folder:
            def incomplete(**options):
                (Path(options['local_dir']) / 'model.bin').write_bytes(b'partial')
            with self.assertRaises(ValueError): install_model(folder, 'test-model', 'owner/repository', downloader=incomplete)
            self.assertFalse((Path(folder) / 'test-model').exists())
            self.assertTrue((Path(folder) / '.downloads/test-model/model.bin').exists())
            install_model(folder, 'test-model', 'owner/repository', downloader=complete_download)
            self.assertTrue((Path(folder) / 'test-model/tokenizer.json').exists())

    def test_path_traversal_and_urls_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError): install_model(folder, '../outside', 'owner/repository')
            with self.assertRaises(ValueError): install_model(folder, 'test', 'https://example.com/model')
