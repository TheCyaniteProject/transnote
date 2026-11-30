import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live_vad import SpeechBoundaries, StreamingVAD


class BoundaryTests(unittest.TestCase):
    def test_silence_speech_and_pause_flush(self):
        events = []
        vad = SpeechBoundaries(lambda start, end: events.append((start, end)))
        for _ in range(40):
            vad.feed(0)
        self.assertEqual(events, [])
        for _ in range(20):
            vad.feed(0.9)
        for _ in range(6):
            vad.feed(0)
        self.assertEqual(events, [])  # 192 ms: do not split yet
        vad.feed(0)  # 224 ms: first 32 ms frame past the 200 ms threshold
        self.assertEqual(len(events), 1)
        self.assertGreater(events[0][0], 0)
        self.assertLess(events[0][1] / 16000, 4)
        vad.feed(0.9)
        vad.flush()
        self.assertEqual(len(events), 2)
        vad.flush()
        self.assertEqual(len(events), 2)

    def test_continuous_speech_is_bounded(self):
        events = []
        vad = SpeechBoundaries(lambda start, end: events.append((start, end)))
        for _ in range(1500):
            vad.feed(0.9)
        vad.flush()
        self.assertGreaterEqual(len(events), 3)
        self.assertTrue(all(end - start <= 320512 for start, end in events))

    def test_real_model_handles_silence_and_native_rates(self):
        for rate in (16000, 44100, 48000):
            events = []
            vad = StreamingVAD(lambda start, end: events.append((start, end)))
            audio = np.zeros(rate * 2, dtype='<i2').tobytes()
            for offset in range(0, len(audio), 4096):
                vad.feed(audio[offset:offset + 4096], rate)
            vad.flush()
            self.assertEqual(events, [])
            self.assertAlmostEqual(vad.boundaries.position / 16000, 2, places=3)


if __name__ == '__main__':
    unittest.main()
