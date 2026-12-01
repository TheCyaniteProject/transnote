"""Streaming long-file transcription with bounded WAV sections and word alignment."""
from contextlib import closing, ExitStack
from difflib import SequenceMatcher
from pathlib import Path
import re
import tempfile
import wave
import av
import numpy as np
from encode_audio import pcm_frames

RATE = 16000
LARGE_FILE_BYTES = 800_000_000
SECTION_BYTES = 400_000_000
SECTION_OVERLAP_SECONDS = 4
WINDOW_OVERLAP_SECONDS = 2
TEMP_ROOT = Path(__file__).resolve().parents[1] / '.data' / 'tmp'


def needs_sections(source, threshold=LARGE_FILE_BYTES):
    if Path(source).stat().st_size > threshold:
        return True
    with av.open(source) as container:
        audio = container.streams.audio
        if not audio:
            raise ValueError('No audio stream found.')
        stream = audio[0]
        duration = float(stream.duration * stream.time_base) if stream.duration is not None and stream.time_base is not None else (container.duration / av.time_base if container.duration is not None else None)
        # Compressed Opus can be small on disk but expand to gigabytes of float32.
        return duration is not None and duration * RATE * 4 > threshold


def audio_sections(source, section_bytes=SECTION_BYTES, overlap_seconds=SECTION_OVERLAP_SECONDS, temp_root=TEMP_ROOT):
    limit = (section_bytes - 44) // 2
    overlap_bytes = int(overlap_seconds * RATE) * 2
    if limit <= overlap_bytes // 2:
        raise ValueError('Section capacity must exceed overlap.')
    Path(temp_root).mkdir(parents=True, exist_ok=True)
    writer = None
    position = 0
    tail = b''
    try:
        with ExitStack() as cleanup:
            directory = cleanup.enter_context(tempfile.TemporaryDirectory(prefix='transcription-', dir=temp_root))
            # Close an active writer before temporary-directory cleanup (also on Windows).
            cleanup.callback(lambda: writer.close() if writer is not None else None)
            number = 0
            for pcm in pcm_frames(source):
                consumed = 0
                while consumed < len(pcm):
                    if writer is None:
                        file = Path(directory) / f'section-{number}.wav'
                        number += 1
                        start = (position - len(tail) // 2) / RATE
                        writer = wave.open(str(file), 'wb')
                        writer.setnchannels(1); writer.setsampwidth(2); writer.setframerate(RATE)
                        writer.writeframesraw(tail)
                        written = len(tail) // 2
                    count = min(len(pcm) - consumed, limit - written)
                    data = pcm[consumed:consumed + count].astype('<i2', copy=False).tobytes()
                    writer.writeframesraw(data)
                    tail = (tail + data)[-overlap_bytes:] if overlap_bytes else b''
                    consumed += count; written += count; position += count
                    if written == limit:
                        writer.close(); writer = None
                        yield str(file), start
                        file.unlink(missing_ok=True)
            if writer is not None:
                writer.close(); writer = None
                yield str(file), start
                file.unlink(missing_ok=True)
    finally:
        if writer is not None:
            writer.close()


def audio_windows(source, seconds=30, overlap_seconds=WINDOW_OVERLAP_SECONDS):
    limit = int(seconds * RATE) * 2
    overlap = int(overlap_seconds * RATE) * 2
    if limit <= overlap:
        raise ValueError('Window duration must exceed overlap.')
    buffer = bytearray()
    position = 0
    emitted = False
    for pcm in pcm_frames(source):
        data = memoryview(pcm.astype('<i2', copy=False)).cast('B')
        consumed = 0
        while consumed < len(data):
            count = min(len(data) - consumed, limit - len(buffer))
            buffer.extend(data[consumed:consumed + count]); consumed += count
            if len(buffer) == limit:
                yield position / RATE, np.frombuffer(bytes(buffer), dtype='<i2').astype(np.float32) / 32768
                position += (limit - overlap) // 2
                buffer = buffer[-overlap:] if overlap else bytearray()
                emitted = True
    if buffer and (not emitted or len(buffer) > overlap):
        yield position / RATE, np.frombuffer(bytes(buffer), dtype='<i2').astype(np.float32) / 32768


def normalized(text):
    return re.sub(r'[^\w]', '', text.casefold())


def merge_words(previous, incoming, overlap_start, previous_end):
    if not previous:
        return incoming
    if not incoming:
        return previous
    # Align only words in the actual shared audio; repeated words elsewhere must survive.
    tail_start = next((i for i, word in enumerate(previous) if word['end'] >= overlap_start - .25), len(previous))
    prefix_end = next((i for i, word in enumerate(incoming) if word['start'] > previous_end + .25), len(incoming))
    old, new = previous[tail_start:], incoming[:prefix_end]
    if not old or not new:
        return previous + incoming
    matches = SequenceMatcher(None, [normalized(w['text']) for w in old], [normalized(w['text']) for w in new], autojunk=False).get_matching_blocks()
    candidates = []
    for match in matches:
        if not match.size or not normalized(old[match.a]['text']):
            continue
        a, b = old[match.a], new[match.b]
        delta = abs((a['start'] + a['end'] - b['start'] - b['end']) / 2)
        if delta <= (1 if match.size > 1 else .5):
            candidates.append((match.size, -delta, match))
    if candidates:
        match = max(candidates, key=lambda item: (item[0], item[1]))[2]
        # Prefer the second pass's complete words over the first pass's clipped ending.
        return previous[:tail_start + match.a] + incoming[match.b:]
    # If wording differs, give each pass ownership of half of the shared time.
    seam = (overlap_start + previous_end) / 2
    left = [word for word in previous if (word['start'] + word['end']) / 2 < seam]
    right = [word for word in incoming if (word['start'] + word['end']) / 2 >= seam]
    if left and right and normalized(left[-1]['text']) == normalized(right[0]['text']) and abs(left[-1]['end'] - right[0]['start']) < 1:
        left.pop()
    return left + right


def words_from_segments(segments, offset):
    words = []
    for segment in segments:
        timed = getattr(segment, 'words', None)
        if timed:
            words.extend({'start': word.start + offset, 'end': word.end + offset, 'text': word.word} for word in timed)
        elif segment.text.strip():
            # Normally unused: word_timestamps=True supplies individual word times.
            words.append({'start': segment.start + offset, 'end': segment.end + offset, 'text': segment.text})
    return words


def group_words(words):
    result = []
    for word in words:
        if not word['text'].strip():
            continue
        if not result or word['start'] - result[-1]['end'] >= 30 or len(result[-1]['text']) >= 1000:
            result.append(dict(word))
        else:
            result[-1]['end'] = max(result[-1]['end'], word['end'])
            result[-1]['text'] += word['text']
    return result


def transcribe_file(model, source):
    sectioned = needs_sections(source)
    sections = audio_sections(source) if sectioned else ((source, offset) for offset in [0])
    words = []
    previous_end = 0
    # Never override model window configuration: Whisper models generally support 30 s.
    window_seconds = getattr(getattr(model, 'feature_extractor', None), 'chunk_length', 30)
    with closing(sections):
        for file, section_offset in sections:
            windows = audio_windows(file, seconds=window_seconds)
            with closing(windows):
                for window_offset, audio in windows:
                    offset = section_offset + window_offset
                    # Context must precede this window, not repeat the audio being re-decoded.
                    history = [word for word in words if word['end'] <= offset]
                    prompt = ''.join(word['text'] for word in history[-80:]).strip() or None
                    segments, _ = model.transcribe(audio, language='en', vad_filter=True, beam_size=1, word_timestamps=True, initial_prompt=prompt)
                    incoming = words_from_segments(segments, offset)
                    words = merge_words(words, incoming, offset, previous_end)
                    previous_end = offset + len(audio) / RATE
                    # Release audio/features before decoding the next window.
                    del segments, incoming, audio, history
    return group_words(words)
