# Local speech models

Place each complete faster-whisper/CTranslate2 model in its own directory here:

```
models/
  tiny.en/
    config.json
    model.bin
    tokenizer.json
    vocabulary.txt
  small.en/
    ...
  distil-large-v3/
    config.json
    model.bin
    tokenizer.json
    vocabulary.json
```

Use the converted CTranslate2 model, such as Systran/faster-whisper-small.en or Systran/faster-distil-whisper-large-v3. Raw OpenAI Whisper checkpoints, GGML/GGUF files, and arbitrary STT architectures are not compatible with this backend. Include all files supplied by the model repository, especially tokenizer and vocabulary files. Files must be local, not symlinks into an external cache.

The directory name is the label in the app. Choose Settings → Refresh models after adding a folder, or restart the app. Models load offline from this folder; the app does not download missing models or tokenizers automatically. `.cache/` is reserved for any library cache and is excluded from model discovery.

You can also install or uninstall models from Settings. An empty installation offers a download prompt at startup. Recommended downloads are configured in the root `model-catalog.json`; downloads are explicit, staged in `.downloads/`, and use only project-local caches. Removing the last model sets recording transcription to Disabled.
