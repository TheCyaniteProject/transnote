import sys
import tempfile
import unittest
import wave
from pathlib import Path
import av
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from import_audio import convert


class ImportTests(unittest.TestCase):
    def test_stereo_wav_converts_to_mono_16khz_without_changing_source(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = Path(folder) / 'source.wav', Path(folder) / 'copy.wav'
            with wave.open(str(source), 'wb') as f:
                f.setnchannels(2); f.setsampwidth(2); f.setframerate(48000)
                f.writeframes(bytes(48000 * 2 * 2))
            original = source.read_bytes()
            result = convert(str(source), str(target))
            self.assertAlmostEqual(result['duration'], 1, places=3)
            with wave.open(str(target), 'rb') as f:
                self.assertEqual((f.getnchannels(), f.getframerate(), f.getsampwidth()), (1, 16000, 2))
                self.assertEqual(f.getnframes(), 16000)
            self.assertEqual(source.read_bytes(), original)
            self.assertFalse(Path(str(target) + '.partial').exists())

    def test_flac_decodes(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = Path(folder) / 'source.flac', Path(folder) / 'copy.wav'
            with av.open(str(source), 'w') as container:
                stream = container.add_stream('flac', rate=16000)
                stream.layout = 'mono'
                frame = av.AudioFrame.from_ndarray(np.zeros((1, 16000), dtype=np.int16), format='s16', layout='mono')
                frame.sample_rate = 16000
                for packet in stream.encode(frame): container.mux(packet)
                for packet in stream.encode(None): container.mux(packet)
            self.assertAlmostEqual(convert(str(source), str(target))['duration'], 1, places=3)

    def test_invalid_file_cleans_partial_output(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = Path(folder) / 'bad.mp3', Path(folder) / 'copy.wav'
            source.write_bytes(b'not audio')
            with self.assertRaises(Exception): convert(str(source), str(target))
            self.assertFalse(target.exists())
            self.assertFalse(Path(str(target) + '.partial').exists())
