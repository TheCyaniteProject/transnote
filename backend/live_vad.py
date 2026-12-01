"""Streaming Silero VAD, isolated from slower Whisper inference.

stdin: JSON lines containing base64 PCM16, rate, or a flush command.
stdout: speech boundaries in original audio sample positions.
"""
import base64
import json
import sys
import numpy as np
from faster_whisper.vad import get_vad_model


class SpeechBoundaries:
    def __init__(self, emit):
        self.emit = emit
        self.position = 0
        self.start = None
        self.silence = 0

    def feed(self, probability, samples=512):
        end = self.position + samples
        if self.start is None and probability >= 0.5:
            self.start = max(0, self.position - 4800)  # 300 ms pre-roll
        if self.start is not None:
            self.silence = self.silence + samples if probability < 0.35 else 0
            if self.silence >= 3200 or end - self.start >= 320000:
                self.emit(self.start, end)  # end after 200 ms silence or 20 s speech
                self.start = None
                self.silence = 0
        self.position = end

    def flush(self):
        if self.start is not None:
            self.emit(self.start, self.position)
        self.start = None
        self.silence = 0


class StreamingVAD:
    def __init__(self, emit, frame_callback=None):
        self.frame_callback = frame_callback
        self.model = get_vad_model()
        self.boundaries = SpeechBoundaries(emit)
        self.pending = np.empty(0, dtype=np.float32)
        self.reset_model()
        self.native_position = 0
        self.next_sample = 0.0
        self.previous = 0.0
        self.rate = 16000

    def reset_model(self):
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros((1, 1, 128), dtype=np.float32)
        self.context = np.zeros(64, dtype=np.float32)

    def feed(self, pcm, rate):
        self.rate = rate
        audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
        if not len(audio):
            return
        # Preserve fractional resampling phase between packets, including 44.1/48 kHz.
        end = self.native_position + len(audio)
        positions = np.arange(self.next_sample, end - 1, rate / 16000)
        if len(positions):
            values = np.interp(positions, np.arange(self.native_position - 1, end), np.concatenate(([self.previous], audio)))
            self.next_sample = positions[-1] + rate / 16000
            self.pending = np.concatenate((self.pending, values.astype(np.float32)))
        self.native_position = end
        self.previous = audio[-1]
        self.process_frames()

    def process_frames(self):
        count = len(self.pending) // 512
        for i in range(count):
            frame = self.pending[i * 512:(i + 1) * 512]
            window = np.concatenate((self.context, frame))[None, :]
            probability, self.h, self.c = self.model.session.run(None, {'input': window, 'h': self.h, 'c': self.c})
            self.context = frame[-64:].copy()
            if self.frame_callback:
                self.frame_callback(frame, float(probability.ravel()[0]))
            self.boundaries.feed(float(probability.ravel()[0]))
        self.pending = self.pending[count * 512:].copy()

    def flush(self):
        # Evaluate the short final frame without advancing the audio clock into padding.
        if len(self.pending):
            size = len(self.pending)
            window = np.concatenate((self.context, np.pad(self.pending, (0, 512 - size))))[None, :]
            probability, self.h, self.c = self.model.session.run(None, {'input': window, 'h': self.h, 'c': self.c})
            if self.frame_callback:
                self.frame_callback(self.pending, float(probability.ravel()[0]))
            self.boundaries.feed(float(probability.ravel()[0]), size)
            self.pending = np.empty(0, dtype=np.float32)
        self.boundaries.flush()
        self.reset_model()


def main():
    def emit(start, end):
        print(json.dumps({'start': round(start * vad.rate / 16000), 'end': min(vad.native_position, round(end * vad.rate / 16000))}), flush=True)
    vad = StreamingVAD(emit)
    for line in sys.stdin:
        request = json.loads(line)
        if request.get('flush'):
            vad.flush()
        else:
            vad.feed(base64.b64decode(request['pcm']), request['rate'])
    vad.flush()


if __name__ == '__main__':
    main()
