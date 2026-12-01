import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import model_store


class LocalModelTests(unittest.TestCase):
    def test_custom_model_folder_and_missing_files(self):
        with tempfile.TemporaryDirectory() as directory, patch('model_store.MODEL_ROOT', Path(directory)):
            folder = Path(directory) / 'distil-large-v3'
            folder.mkdir()
            for name in model_store.REQUIRED_FILES: (folder / name).write_text('{}')
            self.assertEqual(model_store.resolve_model('distil-large-v3'), str(folder))
            (folder / 'tokenizer.json').unlink()
            with self.assertRaisesRegex(ValueError, 'tokenizer.json'): model_store.resolve_model('distil-large-v3')
            with self.assertRaises(ValueError): model_store.resolve_model('../outside')
            with self.assertRaises(ValueError): model_store.resolve_model('/outside')

    def test_external_symlinks_are_not_self_contained(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as outside, patch('model_store.MODEL_ROOT', Path(directory)):
            folder = Path(directory) / 'tiny.en'
            folder.mkdir()
            for name in model_store.REQUIRED_FILES: (folder / name).write_text('{}')
            (folder / 'model.bin').unlink()
            external = Path(outside) / 'model.bin'; external.write_text('external')
            (folder / 'model.bin').symlink_to(external)
            with self.assertRaises(ValueError): model_store.resolve_model('tiny.en')
