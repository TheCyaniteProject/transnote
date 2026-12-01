# 🏳️‍⚧️Note

A minimal, local Electron audio notebook with folders, tags, transcript search, and Python faster-whisper transcription.

## Run

Use Node.js 22+ and Python 3.10+ (use Python 3.10 for the existing environment):

```sh
npm install
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
npm start
```

The app automatically uses the project `.venv` when present. Settings lets you override the Python executable if needed. Choose an output directory to open or create a library. Microphone permission is required. Transcription loads only project-local model folders under `models/`; transcription itself never downloads a model. The startup prompt and Settings offer explicit model downloads; see `models/README.md`. Audio is never uploaded by the app.

Select `tiny.en` for speed, `small.en` for accuracy, or another installed compatible model. Model, transcription mode (including Disabled), CPU/GPU, output type, and bitrate preferences save automatically and are restored on startup. “While recording” displays a bottom panel with a microphone waveform, pause/resume, stop, and live text. Silero VAD detects speech boundaries, keeping a 300 ms lead-in and ending phrases after about 200 ms of silence. Uninterrupted speech is capped at 20 seconds per chunk to keep latency and memory bounded; “After recording” transcribes the complete file. “Disabled” skips transcription; Opus encoding still uses Python for speech detection and compression. Open a saved note and choose a model to Generate Transcription, including regenerating an existing transcript. Live processing is queued, so slower machines can fall behind the recording. The CPU backend uses int8 inference, VAD, and a persistent model worker. Section boundaries can split words; retranscribe the full recording for improved context.

**Opus is the default output**, at 24 kbps VBR mono. Settings → Output File Type also offers WAV, and Opus bitrate offers 16, 24, 32, 48, or 64 kbps. The choices persist across sessions and apply to new recordings and imports; existing files keep their format.

Opus uses Silero VAD to suppress background audio in pauses of at least 30 seconds. It keeps the first 10 seconds after speech and the last 10 seconds before speech resumes, replacing only the middle with silence. Shorter pauses remain untouched. Initial and trailing long silence retain 10 seconds next to speech (or the first 10 seconds for a wholly silent recording). Duration and seeking remain intact. Quiet speech missed by VAD may be suppressed. WAV output preserves all captured audio.

Opus recordings encode directly while capturing. A bounded 30-second PCM look-ahead enables the silence rules; Stop encodes only that remaining tail and closes the Ogg container. There is no full-recording WAV or conversion pass for new Opus recordings. Live transcription still receives original PCM speech chunks before Opus compression.

Recent PCM is journaled in short WAV checkpoints under `.data/tmp/opus-<recording-id>/`, retaining roughly the last 50 seconds (about 1.6 MB at 16 kHz), plus any queued live-transcription spools. Completed Opus pages are written during recording and checkpointed regularly. On restart after a crash, the app repairs the Opus stream with its uncommitted checkpoint tail; recovery can require re-encoding existing audio, but normal Stop does not. Checkpoints are removed only after the completed file and library metadata are saved. A sudden power loss can still lose data not durably written by the OS.

WAV output continues to record directly to WAV without Opus encoding or silence suppression. WAV headers update during capture, and Stop finalizes and syncs the header. At 16 kHz, eight hours of WAV uses about 922 MB; WAV recordings stop before the 4 GiB format limit. Pause excludes paused audio and flushes live speech boundaries in both output modes. Keep sufficient disk space and prevent system sleep during long sessions. Normal app shutdown waits for the small Opus tail to finalize. Pending transcription can be interrupted on shutdown and restarted from note details. Imported files still require conversion to the selected output format; legacy interrupted WAV-to-Opus jobs remain supported.

Each output directory contains `library.json` and `audio/recording_<n>.opus` or `.wav` for new recordings (older UUID filenames remain supported). Renaming, folders, tags, and transcriptions are stored in the library. Switching directories opens a separate library and leaves the previous files in place. Search matches names, tags, and transcript text. Open a note for playback, metadata editing, and full-file retranscription.

## Verify

```sh
npm test
npm run check
.venv/bin/python -m unittest discover -s backend/tests
```

This initial version records microphone input, supports CPU or NVIDIA CUDA inference and English models. It does not capture system audio, sync libraries, or package Python. Install Python dependencies separately before transcription.

## Linux display backend

The launcher passes `--ozone-platform=x11` to Electron before Chromium initializes on Linux, including when launched with `npm start`. X11 or XWayland must be available. To explicitly use Wayland instead:

```sh
npm start -- --ozone-platform=wayland
```

The `start:x11` command remains available as an explicit X11 launcher.

## GPU acceleration

Settings → Use GPU (CUDA) Acceleration switches between CPU (off, int8, default) and NVIDIA CUDA (on, float16) for both live and saved-file transcription. The selection is saved, and can be changed when no recording or transcription is running. Model caching includes the device, so switching acceleration reloads the model. Silero VAD continues to run on CPU.

GPU execution requires a compatible NVIDIA GPU and driver, cuBLAS for CUDA 12, and cuDNN 9; see the [faster-whisper GPU requirements](https://github.com/SYSTRAN/faster-whisper#gpu). GPU failures are reported explicitly; select CPU to continue if CUDA is unavailable.

Transcript text starts a new paragraph after a gap of at least 30 seconds between detected speech. Shorter pauses stay in the same paragraph. Existing notes use their stored segment timing; regenerate a transcript if older segments span a long silence.

## Import audio

Use **Import audio** to select one or more files. MP3, WAV, M4A/AAC, FLAC, Ogg/Opus, AIFF, WMA, and WebM audio are decoded with PyAV into local mono copies using the selected output format (Opus with silence suppression, or 16 kHz WAV), without changing the original files. Imported clips keep the source basename, get a numeric suffix when needed, and appear in the selected folder. Imports follow your saved transcription preference: Disabled saves audio only; either enabled mode transcribes the imported file after conversion. You can also use Generate Transcription from note details.

New recordings use sequential names such as `recording_1`, with matching `.opus` or `.wav` filenames. Internal IDs remain stable when a note is renamed.

## Project-local storage and models

All app-managed runtime data is project-local, except the configured recording library:

```
models/tiny.en/             # complete CTranslate2 model, including tokenizer
models/small.en/
models/distil-large-v3/     # optional: add manually
models/.cache/             # reserved library cache
.data/userData/             # settings.json and Electron preferences
.data/session/              # Electron session data
.data/tmp/                  # live transcription spool and temporary files
.data/cache/                # browser/library caches
.data/logs/                 # logs and crash data have local folders
.venv/                      # Python packages; uses system Python
node_modules/               # Electron and Node dependencies
```

Existing settings are copied once from the old user configuration directory; the old copy is left alone. Existing model snapshots were copied into `models/tiny.en` and `models/small.en` as regular files. The previous shared Hugging Face cache is no longer used by the app and is left intact for other applications. A project-relative Python path is saved for the included `.venv`.

To add a model, place the full **faster-whisper/CTranslate2** export in `models/<name>/`, including `model.bin`, `config.json`, `tokenizer.json`, and vocabulary files supplied by the repository. For example, use the CTranslate2 export `Systran/faster-distil-whisper-large-v3` for `models/distil-large-v3/`. Use **Settings → Refresh models** or restart; both the recording and Generate Transcription selectors discover complete local folders. Raw OpenAI `.pt`, GGML/GGUF, and unrelated STT model formats cannot run in faster-whisper. External cache symlinks are rejected.

Models, `.data`, `.venv`, and `node_modules` are excluded from Git. Copy them too when backing up the complete installation. Virtual environments and Electron binaries remain platform/Python-version specific; system Node, Python, OS libraries, and GPU drivers are not bundled.

## Installing and removing speech models

When the app starts without installed models, it sets recording transcription to **Disabled** and opens a model-download dialog. You can download a model or continue recording without transcription. Installing a model leaves Disabled selected until you choose a transcription mode.

Settings lists recommended models with Download/Uninstall buttons and manually installed models with Uninstall buttons. Downloads show a continuous activity indicator that retains its animation across progress updates, validate the required files, and become available in both model selectors only after completion. Failed or interrupted downloads stay in hidden `models/.downloads/` staging folders and can resume on retry. Explicit downloads access Hugging Face; all downloaded files, metadata, and caches stay within the project. Transcription remains offline.

Edit the root **`model-catalog.json`** and click Refresh models to change recommendations. Each entry in its `models` array has:

```json
{
  "id": "distil-large-v3",
  "repository": "Systran/faster-distil-whisper-large-v3",
  "revision": "main",
  "sizeMB": 1515,
  "description": "Distilled English model; GPU recommended."
}
```

`id` becomes the folder name in `models/`; `repository` must identify a compatible Hugging Face CTranslate2 export. `revision` can be a branch, tag, or commit. `sizeMB` is an approximate download-size hint. The default catalog includes tiny.en, small.en, distil-large-v3, and large-v3-turbo. Duplicate IDs, invalid folder names, and invalid repository identifiers are rejected with a visible error.

Uninstall requires confirmation and is blocked while recording, transcription, conversion, or another model operation is active. Audio and saved transcripts are preserved. Removing the last installed model switches transcription back to Disabled.

## Long-file transcription

Post-recording and imported-file transcription decode audio incrementally. When the file is over 800 MB on disk, or metadata estimates over 800 MB of decoded float32 audio, it is spooled into mono 16 kHz WAV sections of at most 400 MB each. This also protects compressed Opus recordings that are small on disk but contain many hours of audio. MB thresholds use decimal bytes.

Sections are processed sequentially and deleted as soon as their transcription completes. There is 4 seconds of shared audio between sections. Within each section (and for smaller files), only a model-sized audio window is loaded at a time, with 2 seconds of overlap. No whole 400 MB section is handed to faster-whisper as a single in-memory array. Transcript text and timing metadata are retained; audio buffers and model features are released between windows.

The model's supported window size is retained, normally 30 seconds for Whisper. Recent transcript text supplies bounded context to the next window. Overlapping word timestamps and text are aligned to replace clipped boundary words and remove duplicate overlap text. Original timeline offsets are preserved for paragraph breaks; all section and spool files stay under `.data/tmp/`. Interrupted/failed jobs clean up their section files.

The recording-block model and saved-note Generate Transcription model have separate persisted defaults. Changing one does not change the other. Opening a saved note uses the generation default rather than resetting it to the model previously used for that recording.

### Project-local NVIDIA runtime libraries (Linux)

The NVIDIA driver provides access to the GPU but does not install cuBLAS/cuDNN into the app's Python environment. Install optional GPU dependencies with `.venv/bin/python -m pip install -r backend/requirements-gpu.txt`. These libraries stay inside `.venv/`. The app automatically discovers their library directories and supplies `LD_LIBRARY_PATH` before starting each Python worker; no shell exports or system CUDA toolkit installation are needed. Restart the app after installing them. The NVIDIA driver remains a system prerequisite.

## Transcript text documents and microphone selection

Generated transcripts are also saved as UTF-8 `.txt` documents directly in the selected output directory, for example `recording_1.txt`. Paragraph breaks are preserved and timestamps are omitted. Live transcription updates the document as phrases complete; regeneration updates the same file. Existing library transcripts are exported when the library opens. Unrelated existing text files are not overwritten; a numeric suffix avoids collisions. The library still keeps transcript text for search. Deleting a recording moves its transcript document to Trash alongside its audio.

Settings → Audio input device selects the microphone for new recordings and saves that choice. Detect microphones requests microphone permission if needed and refreshes device labels. The selector updates when devices change and is disabled during recording. An unavailable saved microphone prompts you to choose another instead of silently switching inputs. No audio is played when detecting microphones.
