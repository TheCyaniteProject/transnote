"""Bounded-memory, two-pass Opus encoding with timeline-preserving VAD muting."""
import os
import av
import numpy as np
from live_vad import StreamingVAD

RATE = 16000


def pcm_frames(source):
    with av.open(source) as container:
        if not container.streams.audio:
            raise ValueError('No audio stream found.')
        resampler = av.AudioResampler(format='s16', layout='mono', rate=RATE)
        for frame in container.decode(audio=0):
            for converted in resampler.resample(frame):
                yield converted.to_ndarray().reshape(-1).copy()
        for converted in resampler.resample(None):
            yield converted.to_ndarray().reshape(-1).copy()


def silence_ranges(spans, total, rate=RATE):
    """Only long gaps are muted; retain 10 s at each speech boundary."""
    ranges = []
    previous_end = 0
    for start, end in sorted(spans):
        start = min(total, max(0, start))
        end = min(total, max(start, end))
        if start - previous_end >= 30 * rate:
            left, right = previous_end + 10 * rate, start - 10 * rate
            if right > left:
                ranges.append((left, right))
        previous_end = max(previous_end, end)
    # At EOF there is no next utterance to preserve a lead-in for.
    if total - previous_end >= 30 * rate:
        ranges.append((previous_end + 10 * rate, total))
    return ranges


def encode_opus(source, target, bitrate=24):
    if bitrate not in (16, 24, 32, 48, 64):
        raise ValueError('Opus bitrate must be 16, 24, 32, 48, or 64 kbps.')
    spans = []
    detector = StreamingVAD(lambda start, end: spans.append((start, end)))
    total = 0
    for pcm in pcm_frames(source):
        detector.feed(pcm.astype('<i2', copy=False).tobytes(), RATE)
        total += len(pcm)
    detector.flush()
    if not total:
        raise ValueError('The file contains no audio samples.')
    ranges = silence_ranges(spans, total)
    partial = target + '.partial'
    position = 0
    range_index = 0
    try:
        with av.open(partial, 'w', format='ogg') as output:
            stream = output.add_stream('libopus', rate=RATE)
            stream.layout = 'mono'
            stream.bit_rate = bitrate * 1000
            stream.options = {'application': 'voip', 'vbr': 'on'}
            for pcm in pcm_frames(source):
                end = position + len(pcm)
                while range_index < len(ranges) and ranges[range_index][1] <= position:
                    range_index += 1
                index = range_index
                while index < len(ranges) and ranges[index][0] < end:
                    start_zero, end_zero = ranges[index]
                    pcm[max(0, start_zero - position):min(len(pcm), end_zero - position)] = 0
                    index += 1
                frame = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format='s16', layout='mono')
                frame.sample_rate = RATE
                frame.pts = position
                for packet in stream.encode(frame):
                    output.mux(packet)
                position = end
            for packet in stream.encode(None):
                output.mux(packet)
        os.replace(partial, target)
        return {'duration': total / RATE, 'rate': RATE, 'silencedSeconds': sum(end - start for start, end in ranges) / RATE}
    finally:
        if os.path.exists(partial):
            os.unlink(partial)
