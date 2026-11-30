# 🏳️‍⚧️Note

A minimal, local Electron audio notebook with folders, tags, transcript search, and Python faster-whisper transcription.

Electron is pinned to 37.10.3 as a compatibility fallback for the newer Chromium/GNOME font-settings issue. Electron 37 is out of support; revisit this pin before distributing the app.

## Run

Use Node.js 22+ and Python 3.10+:

```sh
npm install
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
npm start
```

The app automatically uses the project `.venv` when present. Settings lets you override the Python executable if needed. Choose an output directory to open or create a library. Microphone permission is required. The first transcription downloads the selected model from Hugging Face; subsequent runs use the local model cache. Audio is never uploaded by the app.

Select `tiny.en` for speed or `small.en` for accuracy. “While recording” displays a bottom panel with a microphone waveform, pause/resume, stop, and live text. Silero VAD detects speech boundaries, keeping a 300 ms lead-in and ending phrases after about 200 ms of silence. Uninterrupted speech is capped at 20 seconds per chunk to keep latency and memory bounded; “After recording” transcribes the complete file. “Disabled” saves audio without starting Python or automatic transcription. Open a saved note and choose a model to Generate Transcription, including regenerating an existing transcript. Live processing is queued, so slower machines can fall behind the recording. The CPU backend uses int8 inference, VAD, and a persistent model worker. Section boundaries can split words; retranscribe the full recording for improved context.

Recordings stream to mono 16-bit WAV at the audio device context rate (16 kHz requested). Pause excludes paused time and audio from the saved recording and flushes the current speech phrase. Audio memory remains bounded during recording; live jobs are spooled to temporary files. At 16 kHz, eight hours uses about 922 MB. WAV's 4 GiB limit safely stops recording before overflow (about 37 hours at 16 kHz). Keep sufficient disk space and prevent system sleep during long sessions. Closing the app finalizes the active WAV; pending transcription is interrupted and can be restarted from note details. WAV headers are updated during capture to preserve audio after an unexpected exit.

Each output directory contains `library.json` and `audio/<clip-id>.wav`. Renaming, folders, tags, and transcriptions are stored in the library. Switching directories opens a separate library and leaves the previous files in place. Search matches names, tags, and transcript text. Open a note for playback, timestamp seeking, metadata editing, and full-file retranscription.

## Verify

```sh
npm test
npm run check
.venv/bin/python -m unittest discover -s backend/tests
```

This initial version records microphone input, uses CPU inference, and supports English models. It does not capture system audio, sync libraries, or package Python. Install Python dependencies separately before transcription.

## Linux display backend

The launcher passes `--ozone-platform=x11` to Electron before Chromium initializes on Linux, including when launched with `npm start`. X11 or XWayland must be available. To explicitly use Wayland instead:

```sh
npm start -- --ozone-platform=wayland
```

The `start:x11` command remains available as an explicit X11 launcher.
