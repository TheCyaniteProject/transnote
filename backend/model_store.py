"""Resolve only complete, project-local faster-whisper/CTranslate2 models."""
from pathlib import Path
import os

MODEL_ROOT = Path(__file__).resolve().parents[1] / 'models'
os.environ['HF_HOME'] = str(MODEL_ROOT / '.cache')
os.environ['HF_HUB_CACHE'] = str(MODEL_ROOT / '.cache' / 'hub')
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'

REQUIRED_FILES = ('config.json', 'model.bin', 'tokenizer.json')


def resolve_model(name):
    if not isinstance(name, str) or not name or name.startswith('.') or '/' in name or '\\' in name:
        raise ValueError('Invalid local model name.')
    root = MODEL_ROOT.resolve()
    folder = (root / name).resolve()
    if folder.parent != root:
        raise ValueError('Model must be inside the project models/ folder.')
    for filename in REQUIRED_FILES:
        file = folder / filename
        if not file.is_file() or not file.resolve().is_relative_to(root):
            raise ValueError(f'Model {name!r} is missing {filename} in models/{name}/. Add a complete faster-whisper/CTranslate2 model folder and refresh models.')
    return str(folder)
