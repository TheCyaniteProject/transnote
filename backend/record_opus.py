"""Record Opus incrementally, with bounded PCM checkpoints and streaming VAD."""
from collections import deque
from pathlib import Path
import base64
import json
import os
import shutil
import sys
import uuid
import wave
import av
import numpy as np
from live_vad import StreamingVAD
from encode_audio import pcm_frames

RATE = 16000


def atomic_json(file, data):
    temporary = str(file) + '.tmp'
    with open(temporary, 'w') as output:
        json.dump(data, output); output.flush(); os.fsync(output.fileno())
    os.replace(temporary, file)


class OpusWriter:
    def __init__(self, file, bitrate):
        if bitrate not in (16, 24, 32, 48, 64):
            raise ValueError('Unsupported Opus bitrate.')
        self.file = open(file, 'wb', buffering=0)
        self.output = av.open(self.file, 'w', format='ogg', buffer_size=4096, options={'flush_packets':'1', 'page_duration':'1000000'})
        self.stream = self.output.add_stream('libopus', rate=RATE)
        self.stream.layout = 'mono'; self.stream.bit_rate = bitrate * 1000
        self.stream.options = {'application':'voip', 'vbr':'on'}
        self.position = 0

    def write(self, pcm):
        frame = av.AudioFrame.from_ndarray(pcm.reshape(1,-1), format='s16', layout='mono')
        frame.sample_rate = RATE; frame.pts = self.position
        for packet in self.stream.encode(frame): self.output.mux(packet)
        self.position += len(pcm)

    def checkpoint(self):
        self.file.flush(); os.fsync(self.file.fileno())

    def finish(self):
        for packet in self.stream.encode(None): self.output.mux(packet)
        self.output.close(); self.checkpoint(); self.file.close()

    def abort(self):
        try: self.output.close()
        except Exception: pass
        self.file.close()


class SilenceBuffer:
    def __init__(self, write):
        self.write = write
        self.pending = deque(); self.pending_samples = 0
        self.total = 0; self.last_speech = 0
        self.active = None; self.ranges = deque(); self.silenced = 0

    def feed(self, pcm, speech):
        start = self.total; self.total += len(pcm)
        if speech:
            if self.active is not None:
                end = max(self.active, start - 10 * RATE)
                self.ranges.append((self.active, end))
            self.active = None; self.last_speech = self.total
        elif self.total - self.last_speech >= 30 * RATE:
            self.active = self.last_speech + 10 * RATE
        self.pending.append((start, pcm.copy())); self.pending_samples += len(pcm)
        # The 30 s look-ahead permits retroactive muting and a 10 s speech lead-in.
        while self.pending_samples > 30 * RATE + 512:
            self.commit()

    def commit(self):
        start, pcm = self.pending.popleft(); end = start + len(pcm)
        while self.ranges and self.ranges[0][1] <= start: self.ranges.popleft()
        intervals = list(self.ranges)
        if self.active is not None: intervals.append((self.active, self.total))
        for left, right in intervals:
            lo, hi = max(start,left), min(end,right)
            if hi > lo:
                pcm[lo-start:hi-start] = 0; self.silenced += hi-lo
        self.write(pcm); self.pending_samples -= len(pcm)

    def finish(self):
        while self.pending: self.commit()


class Journal:
    """Only the recent uncommitted PCM tail is retained, in five-second WAV files."""
    def __init__(self, directory):
        self.directory = Path(directory); self.directory.mkdir(parents=True,exist_ok=True)
        self.position = 0; self.writer = None; self.handle = None
        self.block_start = 0; self.block_size = 0
        self.files = deque()

    def write(self, pcm):
        consumed = 0
        while consumed < len(pcm):
            if self.writer is None:
                self.block_start = self.position; self.block_size = 0
                file = self.directory / f'{self.block_start:016d}.wav'
                self.handle = open(file,'wb',buffering=0)
                self.writer = wave.open(self.handle,'wb')
                self.writer.setnchannels(1); self.writer.setsampwidth(2); self.writer.setframerate(RATE)
            count = min(5 * RATE - self.block_size,len(pcm)-consumed)
            self.writer.writeframes(pcm[consumed:consumed+count].astype('<i2',copy=False).tobytes())
            self.position += count; self.block_size += count; consumed += count
            if self.block_size == 5 * RATE: self.close_block()

    def close_block(self):
        if self.writer is not None:
            self.writer.close(); self.handle.flush(); os.fsync(self.handle.fileno()); self.handle.close()
            self.files.append((self.block_start,self.position))
            self.writer = self.handle = None

    def checkpoint(self, committed):
        if self.handle is not None: self.handle.flush(); os.fsync(self.handle.fileno())
        # Keep 10 s behind the encoder as protection for buffered/incomplete Ogg pages.
        while self.files and self.files[0][1] < committed - 10 * RATE:
            start, _ = self.files.popleft()
            (self.directory / f'{start:016d}.wav').unlink(missing_ok=True)


class Recorder:
    def __init__(self, target, directory, bitrate, live=False, emit=None, journal=True):
        self.target = str(target); self.directory = Path(directory)
        self.directory.mkdir(parents=True,exist_ok=True)
        self.bitrate = bitrate; self.live = live; self.emit = emit or (lambda event: None)
        self.writer = OpusWriter(target,bitrate)
        self.buffer = SilenceBuffer(self.writer.write)
        self.journal = Journal(directory) if journal else None
        self.raw = deque(); self.raw_start = 0; self.raw_bytes = 0; self.last_live_end = 0
        self.last_checkpoint = 0
        self.vad = StreamingVAD(self.speech, self.frame)

    def frame(self, samples, probability):
        pcm = np.clip(samples * 32768,-32768,32767).astype(np.int16)
        if self.journal: self.journal.write(pcm)
        if self.live:
            self.raw.append(pcm.tobytes()); self.raw_bytes += pcm.nbytes
            while self.raw and self.raw_bytes - len(self.raw[0]) >= 22 * RATE * 2:
                data = self.raw.popleft(); self.raw_start += len(data)//2; self.raw_bytes -= len(data)
        self.buffer.feed(pcm, probability >= .35)
        if self.buffer.total - self.last_checkpoint >= 5 * RATE:
            self.last_checkpoint = self.buffer.total
            self.writer.checkpoint()
            if self.journal: self.journal.checkpoint(self.writer.position)
            atomic_json(self.directory/'capture.json',{'samples':self.buffer.total,'committed':self.writer.position,'bitrate':self.bitrate})
            self.emit({'event':'progress','duration':self.buffer.total/RATE})

    def speech(self, start, end):
        if not self.live: return
        start = max(start,self.last_live_end,self.raw_start)
        end = min(end,self.buffer.total)
        if end <= start: return
        pcm = b''.join(self.raw)[(start-self.raw_start)*2:(end-self.raw_start)*2]
        file = self.directory.parent / f'live-{uuid.uuid4()}.wav'
        with wave.open(str(file),'wb') as output:
            output.setnchannels(1);output.setsampwidth(2);output.setframerate(RATE);output.writeframes(pcm)
        self.last_live_end = end
        self.emit({'event':'speech','file':str(file.resolve()),'offset':start/RATE})

    def feed(self, pcm, rate): self.vad.feed(pcm,rate)
    def pause(self): self.vad.flush()

    def finish(self):
        self.vad.flush(); self.buffer.finish(); self.writer.finish()
        if self.journal: self.journal.close_block()
        result = {'event':'finished','duration':self.buffer.total/RATE,'silencedSeconds':self.buffer.silenced/RATE}
        atomic_json(self.directory/'finalized.json',result)
        # Leave the completion marker until Electron has committed the library.
        for file in self.directory.glob('*.wav'): file.unlink(missing_ok=True)
        self.emit(result)
        return result

    def abort(self):
        if self.journal: self.journal.close_block()
        self.writer.abort()


def recover(target, directory, bitrate, emit):
    target = Path(target); directory = Path(directory)
    marker = directory/'finalized.json'
    if marker.exists() and target.exists() and target.stat().st_size:
        result = json.loads(marker.read_text()); emit(result); return result
    files = sorted(directory.glob('[0-9]*.wav'))
    repairing = Path(str(target)+'.repairing')
    work = directory/'repair-work'
    recorder = Recorder(repairing,work,bitrate,emit=lambda event: None,journal=False)
    position = 0
    try:
        if target.exists() and target.stat().st_size:
            for pcm in pcm_frames(str(target)):
                recorder.feed(pcm.astype('<i2',copy=False).tobytes(),RATE); position += len(pcm)
        for file in files:
            start = int(file.stem)
            with wave.open(str(file),'rb') as source:
                pcm = source.readframes(source.getnframes())
            end = start + len(pcm)//2
            if end <= position: continue
            if start > position: raise ValueError('Recovery audio has a gap; the original files have been kept.')
            pcm = pcm[max(0,position-start)*2:]
            recorder.feed(pcm,RATE); position += len(pcm)//2
        if not position: raise ValueError('No recoverable audio was found.')
        result = recorder.finish()
        os.replace(repairing,target)
        atomic_json(marker,result)
        emit(result); return result
    except Exception:
        recorder.abort(); raise
    finally:
        repairing.unlink(missing_ok=True)
        shutil.rmtree(work,ignore_errors=True)


def main():
    target,directory,bitrate,mode = sys.argv[1:5]
    emit = lambda event: print(json.dumps(event),flush=True)
    if mode == 'recover':
        recover(target,directory,int(bitrate),emit); return
    recorder = Recorder(target,directory,int(bitrate),live=mode=='live',emit=emit)
    emit({'event':'ready'})
    try:
        for line in sys.stdin:
            request = json.loads(line)
            if request.get('flush'): recorder.pause()
            else: recorder.feed(base64.b64decode(request['pcm']),request['rate'])
        recorder.finish()
    except Exception:
        recorder.abort(); raise


if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(json.dumps({'event':'error','error':str(error)}),flush=True)
        sys.exit(1)
