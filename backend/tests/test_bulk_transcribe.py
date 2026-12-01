import sys
import tempfile
import unittest
import wave
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bulk_transcribe as bulk


def word(start, end, text):
    return {'start': start, 'end': end, 'text': text}


class BulkTests(unittest.TestCase):
    def source(self, folder, seconds=12):
        file = Path(folder) / 'source.wav'
        values = np.arange(bulk.RATE * seconds, dtype=np.int16)
        with wave.open(str(file), 'wb') as output:
            output.setnchannels(1); output.setsampwidth(2); output.setframerate(bulk.RATE)
            output.writeframes(values.tobytes())
        return file, values

    def test_sections_are_bounded_overlap_and_cleanup(self):
        with tempfile.TemporaryDirectory() as folder:
            source, original = self.source(folder)
            temp = Path(folder) / 'spool'
            offsets = []
            with closing(bulk.audio_sections(source, section_bytes=44 + 5 * bulk.RATE * 2, overlap_seconds=1, temp_root=temp)) as sections:
                for file, offset in sections:
                    self.assertLessEqual(Path(file).stat().st_size, 44 + 5 * bulk.RATE * 2)
                    with wave.open(file, 'rb') as audio:
                        pcm = np.frombuffer(audio.readframes(audio.getnframes()), dtype='<i2')
                    start = round(offset * bulk.RATE)
                    np.testing.assert_array_equal(pcm, original[start:start + len(pcm)])
                    offsets.append(offset)
            self.assertEqual(offsets, [0, 4, 8])
            self.assertEqual(list(temp.iterdir()), [])

    def test_abandoned_section_cleans_temp_files(self):
        with tempfile.TemporaryDirectory() as folder:
            source, _ = self.source(folder)
            temp = Path(folder) / 'spool'
            sections = bulk.audio_sections(source, section_bytes=44 + 5 * bulk.RATE * 2, overlap_seconds=1, temp_root=temp)
            file, _ = next(sections)
            self.assertTrue(Path(file).exists())
            sections.close()
            self.assertEqual(list(temp.iterdir()), [])

    def test_decode_failure_cleans_an_open_section(self):
        def broken_audio(_):
            yield np.zeros(16000, dtype=np.int16)
            raise ValueError('Decode failed')
        with tempfile.TemporaryDirectory() as folder, patch('bulk_transcribe.pcm_frames', broken_audio):
            temp = Path(folder) / 'spool'
            with self.assertRaisesRegex(ValueError, 'Decode failed'):
                list(bulk.audio_sections('ignored', temp_root=temp))
            self.assertEqual(list(temp.iterdir()), [])

    def test_prompt_does_not_include_words_from_the_shared_audio(self):
        class Model:
            feature_extractor = SimpleNamespace(chunk_length=5)
            calls = []
            def transcribe(self, audio, **options):
                self.calls.append(options)
                return iter([SimpleNamespace(start=4,end=4.8,text=' Shared.',words=[SimpleNamespace(start=4,end=4.8,word=' Shared.')])]), None
        with tempfile.TemporaryDirectory() as folder:
            source, _ = self.source(folder, seconds=8)
            model = Model()
            bulk.transcribe_file(model, source)
            self.assertGreaterEqual(len(model.calls), 2)
            self.assertIsNone(model.calls[1]['initial_prompt'])

    def test_windows_never_load_whole_audio_and_cover_tail(self):
        with tempfile.TemporaryDirectory() as folder:
            source, _ = self.source(folder)
            windows = list(bulk.audio_windows(source, seconds=5, overlap_seconds=1))
            self.assertEqual([offset for offset, _ in windows], [0, 4, 8])
            self.assertEqual([len(audio) for _, audio in windows], [80000, 80000, 64000])
            self.assertTrue(all(audio.dtype == np.float32 for _, audio in windows))
            self.assertTrue(bulk.needs_sections(source, threshold=100))
            # Decoded float32 can cross the limit even when the source WAV does not.
            self.assertTrue(bulk.needs_sections(source, threshold=600000))

    def test_boundary_words_align_without_duplicate_or_missing_word(self):
        old = [word(26,27,' The'), word(28,28.5,' quick'), word(28.6,29.2,' brown'), word(29.3,30,' fo')]
        new = [word(28.1,28.6,' quick'), word(28.7,29.3,' brown'), word(29.4,30.2,' fox'), word(30.3,31,' jumps.')]
        merged = bulk.merge_words(old, new, 28, 30)
        self.assertEqual(''.join(w['text'] for w in merged), ' The quick brown fox jumps.')

    def test_genuine_repetition_and_words_after_silence_survive(self):
        old = [word(0,1,' Yes.')]
        new = [word(28.1,28.7,' Yes.'), word(29,30,' Again.')]
        self.assertEqual(len(bulk.merge_words(old,new,28,30)),3)

    def test_paragraphs_survive_and_default_model_window_is_not_overridden(self):
        class Model:
            feature_extractor = SimpleNamespace(chunk_length=5)
            calls = []
            def transcribe(self, audio, **options):
                self.calls.append((len(audio), options))
                return iter([SimpleNamespace(start=0,end=1,text=' Test.',words=[SimpleNamespace(start=0,end=1,word=' Test.')])]), None
        with tempfile.TemporaryDirectory() as folder:
            source, _ = self.source(folder)
            model = Model()
            result = bulk.transcribe_file(model, source)
            self.assertTrue(result)
            self.assertGreater(len(model.calls),1)
            self.assertTrue(all(length <= 5*bulk.RATE for length,_ in model.calls))
            self.assertTrue(all('chunk_length' not in options for _,options in model.calls))
            self.assertIsNotNone(model.calls[1][1]['initial_prompt'])
        self.assertEqual(len(bulk.group_words([word(0,1,' One.'),word(31,32,' Two.')])),2)
