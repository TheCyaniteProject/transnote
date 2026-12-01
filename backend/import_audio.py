"""Decode an imported file incrementally into the library PCM WAV format."""
import json
import os
import sys
import wave
import av


def convert(source, target, bitrate=24):
    if target.lower().endswith('.opus'):
        from encode_audio import encode_opus
        return encode_opus(source, target, bitrate)
    partial = target + '.partial'
    samples = 0
    try:
        with av.open(source) as container, wave.open(partial, 'wb') as output:
            if not container.streams.audio:
                raise ValueError('No audio stream found in this file.')
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(16000)
            resampler = av.AudioResampler(format='s16', layout='mono', rate=16000)

            def write(frame):
                nonlocal samples
                pcm = frame.to_ndarray().tobytes()
                if samples * 2 + len(pcm) > 0xffffff00:
                    raise ValueError('Audio exceeds the WAV size limit (about 37 hours).')
                output.writeframesraw(pcm)
                samples += frame.samples

            for frame in container.decode(audio=0):
                for converted in resampler.resample(frame):
                    write(converted)
            for converted in resampler.resample(None):
                write(converted)
            if not samples:
                raise ValueError('The file contains no audio samples.')
        os.replace(partial, target)
        return {'duration': samples / 16000, 'rate': 16000}
    finally:
        if os.path.exists(partial):
            os.unlink(partial)


if __name__ == '__main__':
    try:
        print(json.dumps(convert(sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 24)), flush=True)
    except Exception as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
        sys.exit(1)
