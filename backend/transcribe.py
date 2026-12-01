"""Persistent JSON-lines worker. Models are downloaded once, then cached locally."""
import json
import sys
from model_store import resolve_model
from bulk_transcribe import transcribe_file


def transcript_segments(segments):
    # Word timing preserves long silences even if Whisper groups both sides
    # of a VAD-filtered pause into one segment.
    result = []
    for segment in segments:
        words = getattr(segment, 'words', None)
        if not words:
            result.append({'start': segment.start, 'end': segment.end, 'text': segment.text})
            continue
        group = None
        for word in words:
            if group is None or word.start - group['end'] >= 30:
                group = {'start': word.start, 'end': word.end, 'text': word.word}
                result.append(group)
            else:
                group['end'] = word.end
                group['text'] += word.word
    return result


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
            model_path = resolve_model(name)
            device = request.get('device', 'cpu')
            if device not in ('cpu', 'cuda'):
                raise ValueError('Unsupported transcription device')
            key = (name, device)
            if key not in models:
                if device == 'cuda':
                    import ctranslate2
                    if ctranslate2.get_cuda_device_count() < 1:
                        raise RuntimeError('No usable NVIDIA CUDA GPU found. Check the NVIDIA driver or select CPU in Settings.')
                models.clear()
                models[key] = WhisperModel(model_path, device=device, compute_type='float16' if device == 'cuda' else 'int8', local_files_only=True)
            result = {'id': request['id'], 'segments': transcribe_file(models[key], request['file'])}
        except Exception as exc:
            message = str(exc)
            if request.get('device') == 'cuda':
                message += ' GPU acceleration requires a compatible NVIDIA GPU, driver, cuBLAS for CUDA 12, and cuDNN 9. You can select CPU in Settings.'
            result = {'id': request.get('id'), 'error': message}
        print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
