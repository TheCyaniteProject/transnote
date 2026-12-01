import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from encode_audio import encode_opus, pcm_frames, silence_ranges


class OpusTests(unittest.TestCase):
    def test_long_gap_keeps_ten_seconds_on_both_sides(self):
        self.assertEqual(silence_ranges([(0, 5), (65, 70)], 70, rate=1), [(15, 55)])
        self.assertEqual(silence_ranges([(0, 5), (34, 40)], 40, rate=1), [])
        self.assertEqual(silence_ranges([(0, 5), (35, 40)], 40, rate=1), [(15, 25)])
        self.assertEqual(silence_ranges([(0, 5)], 65, rate=1), [(15, 65)])
        self.assertEqual(silence_ranges([(60, 65)], 65, rate=1), [(10, 50)])
        self.assertEqual(silence_ranges([], 60, rate=1), [(10, 60)])
        self.assertEqual(silence_ranges([], 29, rate=1), [])

    def test_opus_roundtrip_bitrates_duration_and_actual_muting(self):
        rate = 16000
        class Detector:
            def __init__(self, emit): self.emit = emit
            def feed(self, *args): pass
            def flush(self):
                self.emit(0, 5 * rate)
                self.emit(65 * rate, 70 * rate)
        with tempfile.TemporaryDirectory() as folder:
            source = str(Path(folder) / 'input.wav')
            noise = np.random.default_rng(7).integers(-6000, 6000, rate * 80, dtype=np.int16)
            with wave.open(source, 'wb') as output:
                output.setnchannels(1); output.setsampwidth(2); output.setframerate(rate)
                output.writeframes(noise.tobytes())
            sizes = []
            with patch('encode_audio.StreamingVAD', Detector):
                for bitrate in (16, 24, 32, 48, 64):
                    target = str(Path(folder) / f'output-{bitrate}.opus')
                    result = encode_opus(source, target, bitrate)
                    self.assertEqual(result['duration'], 80)
                    self.assertEqual(result['silencedSeconds'], 40)
                    decoded = np.concatenate(list(pcm_frames(target))).astype(np.float32)
                    self.assertAlmostEqual(len(decoded) / rate, 80, places=3)
                    self.assertLess(np.abs(decoded[30 * rate:31 * rate]).mean(), 1)
                    self.assertGreater(np.abs(decoded[12 * rate:13 * rate]).mean(), 100)
                    self.assertGreater(np.abs(decoded[60 * rate:61 * rate]).mean(), 100)
                    self.assertGreater(np.abs(decoded[77 * rate:78 * rate]).mean(), 100)
                    sizes.append(Path(target).stat().st_size)
                    self.assertFalse(Path(target + '.partial').exists())
            self.assertEqual(sizes, sorted(sizes))
            self.assertEqual(len(set(sizes)), 5)
            self.assertTrue(Path(source).exists())

    def test_invalid_bitrate_is_rejected_before_reading(self):
        with self.assertRaises(ValueError): encode_opus('missing', 'missing.opus', 128)
