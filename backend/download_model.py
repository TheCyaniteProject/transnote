"""Explicit online installer. Staging and library caches stay inside models/."""
import json
import os
import re
import sys
import time
from pathlib import Path


def validate_download(folder):
    folder = Path(folder).resolve()
    for name in ('model.bin', 'config.json', 'tokenizer.json'):
        file = folder / name
        if not file.is_file() or not file.stat().st_size or not file.resolve().is_relative_to(folder):
            raise ValueError(f'The download is missing a valid {name}.')
    for name in ('config.json', 'tokenizer.json'):
        with (folder / name).open() as source:
            if not isinstance(json.load(source), dict):
                raise ValueError(f'Invalid {name}.')
    if not any((folder / name).is_file() for name in ('vocabulary.txt', 'vocabulary.json')):
        raise ValueError('The download is missing the model vocabulary.')


def install_model(root, name, repository, revision='main', downloader=None):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}', name):
        raise ValueError('Invalid model folder name.')
    if not re.fullmatch(r'[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+', repository):
        raise ValueError('Invalid Hugging Face repository.')
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    destination = root / name
    if destination.exists():
        raise ValueError(f'models/{name}/ already exists. Refresh models or remove the incomplete folder before installing.')
    staging = root / '.downloads' / name
    staging.mkdir(parents=True, exist_ok=True)
    if not staging.resolve().is_relative_to(root):
        raise ValueError('Download staging must be inside models/.')
    if downloader is None:
        from huggingface_hub import snapshot_download
        downloader = snapshot_download
    downloader(repo_id=repository, revision=revision, local_dir=str(staging), cache_dir=str(root / '.cache' / 'hub'), local_files_only=False, allow_patterns=['*.bin', '*.json', '*.txt', '*.model'], max_workers=2)
    validate_download(staging)
    # A failed or interrupted download stays hidden and can resume next time.
    if destination.exists():
        raise ValueError('A model folder appeared during download; it has not been overwritten.')
    os.rename(staging, destination)
    return str(destination)


def main():
    root, name, repository, revision = sys.argv[1:5]
    root = str(Path(root).resolve())
    os.environ['HF_HOME'] = str(Path(root) / '.cache')
    os.environ['HF_HUB_CACHE'] = str(Path(root) / '.cache' / 'hub')
    os.environ['HF_XET_CACHE'] = str(Path(root) / '.cache' / 'xet')
    os.environ['HF_HUB_OFFLINE'] = '0'
    os.environ['TRANSFORMERS_OFFLINE'] = '0'
    os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
    # Report real file progress without claiming a byte-based overall percentage.
    from huggingface_hub import snapshot_download
    from tqdm.auto import tqdm

    class Progress(tqdm):
        last_report = 0
        def update(self, amount=1):
            result = super().update(amount)
            now = time.monotonic()
            if now - self.last_report > 0.4:
                self.last_report = now
                print(json.dumps({'event': 'progress', 'completed': self.n, 'total': self.total}), flush=True)
            return result

    def download(**options):
        return snapshot_download(**options, tqdm_class=Progress)
    try:
        install_model(root, name, repository, revision, downloader=download)
        print(json.dumps({'event': 'installed', 'id': name}), flush=True)
    except Exception as exc:
        print(json.dumps({'event': 'error', 'error': str(exc)}), flush=True)
        sys.exit(1)


if __name__ == '__main__':
    main()
