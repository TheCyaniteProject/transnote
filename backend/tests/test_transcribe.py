import io
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import transcribe


class DeviceTests(unittest.TestCase):
    def run_worker(self, requests, gpu_count=1):
        loads = []

        class Model:
            def __init__(self, name, **options):
                loads.append((name, options))

            def transcribe(self, *args, **options):
                return iter([]), None

        output = io.StringIO()
        with patch.dict(sys.modules, {
            'faster_whisper': SimpleNamespace(WhisperModel=Model),
            'ctranslate2': SimpleNamespace(get_cuda_device_count=lambda: gpu_count),
        }), patch('transcribe.resolve_model', lambda name: 'models/' + name), patch('transcribe.transcribe_file', lambda model, source: []), patch('sys.stdin', io.StringIO(''.join(json.dumps(dict(id=i, file='test.wav', model='tiny.en', **request)) + '\n' for i, request in enumerate(requests)))), patch('sys.stdout', output):
            transcribe.main()
        return loads, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_device_switch_reloads_model_and_matching_requests_reuse_it(self):
        loads, results = self.run_worker([{}, {}, {'device': 'cuda'}, {'device': 'cuda'}, {'device': 'cpu'}])
        self.assertEqual([options for _, options in loads], [
            {'device': 'cpu', 'compute_type': 'int8', 'local_files_only': True},
            {'device': 'cuda', 'compute_type': 'float16', 'local_files_only': True},
            {'device': 'cpu', 'compute_type': 'int8', 'local_files_only': True},
        ])
        self.assertTrue(all('segments' in result for result in results))

    def test_unavailable_gpu_reports_error_and_cpu_still_works(self):
        loads, results = self.run_worker([{'device': 'cuda'}, {'device': 'cpu'}], gpu_count=0)
        self.assertIn('No usable NVIDIA CUDA GPU', results[0]['error'])
        self.assertEqual(loads[0][1]['device'], 'cpu')
        self.assertIn('segments', results[1])

    def test_long_pause_inside_whisper_segment_preserves_paragraph_boundary(self):
        segment = SimpleNamespace(words=[
            SimpleNamespace(start=0, end=1, word=' Hello'),
            SimpleNamespace(start=1.2, end=2, word=' there.'),
            SimpleNamespace(start=32, end=33, word=' Next paragraph.'),
        ])
        groups = transcribe.transcript_segments([segment])
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]['text'], ' Hello there.')
        self.assertEqual(groups[1]['start'] - groups[0]['end'], 30)

    def test_invalid_device_is_rejected(self):
        loads, results = self.run_worker([{'device': 'invalid'}])
        self.assertEqual(loads, [])
        self.assertIn('Unsupported transcription device', results[0]['error'])


if __name__ == '__main__':
    unittest.main()
