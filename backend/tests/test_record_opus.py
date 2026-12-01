import base64
import json
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from record_opus import RATE, Recorder, SilenceBuffer, recover
from encode_audio import pcm_frames


class DirectOpusTests(unittest.TestCase):
    def test_streaming_silence_keeps_edges_and_bounds_memory(self):
        encoded=[]; gate=SilenceBuffer(lambda pcm:encoded.append(pcm.copy()))
        samples=np.full(80*RATE,1000,dtype=np.int16)
        for start in range(0,len(samples),512):
            speech=start < 5*RATE or 65*RATE <= start < 70*RATE
            gate.feed(samples[start:start+512],speech)
            self.assertLessEqual(gate.pending_samples,30*RATE+512)
        self.assertGreater(sum(len(pcm) for pcm in encoded),49*RATE)
        gate.finish(); output=np.concatenate(encoded)
        self.assertEqual(len(output),len(samples))
        self.assertEqual(output[30*RATE:31*RATE].max(),0)
        self.assertEqual(output[12*RATE:13*RATE].min(),1000)
        self.assertEqual(output[60*RATE:61*RATE].min(),1000)
        self.assertEqual(output[78*RATE:79*RATE].min(),1000)

    def test_opus_is_written_before_stop_and_short_capture_finishes(self):
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'recording.opus'; recovery=Path(root)/'recovery'
            recorder=Recorder(target,recovery,24)
            pcm=np.zeros(RATE*42,dtype=np.int16)
            for start in range(0,len(pcm),2048): recorder.feed(pcm[start:start+2048].tobytes(),RATE)
            self.assertGreater(target.stat().st_size,0)
            self.assertGreater(recorder.writer.position,10*RATE)
            self.assertLessEqual(sum(file.stat().st_size for file in recovery.glob('*.wav')),50*RATE*2)
            recorder.pause()  # Must not flush the encoder's silence look-ahead.
            self.assertGreater(recorder.buffer.pending_samples,20*RATE)
            result=recorder.finish()
            self.assertAlmostEqual(result['duration'],42,places=3)
            self.assertEqual(list(recovery.glob('*.wav')),[])
            self.assertTrue((recovery/'finalized.json').exists())
            decoded=sum(len(pcm) for pcm in pcm_frames(str(target)))
            self.assertAlmostEqual(decoded/RATE,42,places=3)

    def test_live_chunks_contain_original_pcm_not_compressed_audio(self):
        with tempfile.TemporaryDirectory() as root:
            events=[]
            recorder=Recorder(Path(root)/'recording.opus',Path(root)/'recovery',24,live=True,emit=events.append)
            original=np.random.default_rng(5).integers(-20000,20000,RATE*2,dtype=np.int16)
            for start in range(0,len(original),512):
                recorder.frame(original[start:start+512].astype(np.float32)/32768,.9)
            recorder.speech(0,len(original))
            chunk=next(event for event in events if event['event']=='speech')
            with wave.open(chunk['file'],'rb') as source:
                raw=np.frombuffer(source.readframes(source.getnframes()),dtype='<i2')
            np.testing.assert_array_equal(raw,original)
            recorder.finish()

    def test_crash_before_first_opus_page_recovers_the_pcm_tail(self):
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'recording.opus';directory=Path(root)/'recovery'
            recorder=Recorder(target,directory,24)
            recorder.feed(np.zeros(8*RATE,dtype=np.int16).tobytes(),RATE)
            recorder.abort()
            result=recover(target,directory,24,lambda event:None)
            # A hard interruption can lose the unprocessed partial VAD frame (under 32 ms).
            self.assertAlmostEqual(result['duration'],8,delta=.04)
            self.assertAlmostEqual(sum(len(pcm) for pcm in pcm_frames(str(target)))/RATE,result['duration'],places=3)

    @unittest.skipIf(sys.platform=='win32','SIGKILL crash simulation is Unix-specific')
    def test_hard_crash_recovers_the_uncommitted_tail(self):
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'recording.opus'; directory=Path(root)/'recovery'
            script=Path(__file__).resolve().parents[1]/'record_opus.py'
            child=subprocess.Popen([sys.executable,str(script),str(target),str(directory),'16','disabled'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
            try:
                self.assertEqual(json.loads(child.stdout.readline())['event'],'ready')
                data=np.zeros(46*RATE,dtype=np.int16).tobytes()
                for start in range(0,len(data),4096): child.stdin.write(json.dumps({'pcm':base64.b64encode(data[start:start+4096]).decode(),'rate':RATE})+'\n')
                child.stdin.flush()
                while True:
                    event=json.loads(child.stdout.readline())
                    if event.get('event')=='progress' and event['duration']>=45: break
                child.kill();child.wait(timeout=10)
                result=recover(target,directory,16,lambda event:None)
                self.assertGreaterEqual(result['duration'],45)
                self.assertLessEqual(result['duration'],46)
                decoded=sum(len(pcm) for pcm in pcm_frames(str(target)))
                self.assertAlmostEqual(decoded/RATE,result['duration'],places=3)
            finally:
                if child.poll() is None:child.kill();child.wait()
                for stream in (child.stdin,child.stdout,child.stderr):stream.close()
