"""Persistent JSON-lines worker. Models are downloaded once, then cached locally."""
import json
import sys


def main():
    models = {}
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            try:
                from faster_whisper import WhisperModel
            except ModuleNotFoundError as exc:
                if exc.name == 'faster_whisper':
                    raise RuntimeError(
                        f'faster-whisper is not installed for {sys.executable}. '
                        'Select the project .venv Python executable in Settings, '
                        'or install backend/requirements.txt in the selected Python environment.'
                    ) from exc
                raise
            name = request['model']
            if name not in ('tiny.en', 'small.en'):
                raise ValueError('Unsupported model')
            if name not in models:
                models.clear()
                models[name] = WhisperModel(name, device='cpu', compute_type='int8')
            segments, _ = models[name].transcribe(request['file'], language='en', vad_filter=True, beam_size=1)
            result = {'id': request['id'], 'segments': [
                {'start': s.start, 'end': s.end, 'text': s.text} for s in segments
            ]}
        except Exception as exc:
            result = {'id': request.get('id'), 'error': str(exc)}
        print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
