const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeTranscript, audioPath, availableAudioName, formatTranscript, wavHeader, atomicJSON, loadLibrary } = require('../electron/storage.cjs');
test('multi-hour WAV headers retain accurate byte counts and PCM format', () => {
  const bytes = 16000 * 2 * 60 * 60 * 8;
  const h = wavHeader(bytes, 16000);
  assert.equal(h.toString('ascii', 0, 4), 'RIFF');
  assert.equal(h.readUInt32LE(4), bytes + 36);
  assert.equal(h.readUInt32LE(40), bytes);
  assert.equal(h.readUInt32LE(24), 16000);
  assert.equal(h.readUInt16LE(22), 1);
  assert.equal(h.readUInt16LE(34), 16);
});
test('independent output directories persist their own library', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-test-'));
  try {
    const a = loadLibrary(path.join(dir, 'a'));
    a.clips.push({ id: 'one', transcript: 'A thought', tags: ['idea'] });
    atomicJSON(path.join(dir, 'a', 'library.json'), a);
    assert.deepEqual(loadLibrary(path.join(dir, 'a')), a);
    assert.deepEqual(loadLibrary(path.join(dir, 'b')).clips, []);
    assert.equal(fs.existsSync(path.join(dir, 'a', 'library.json.tmp')), false);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('long silences create paragraphs while short pauses keep text together', () => {
  assert.equal(formatTranscript([
    { start: 0, end: 2, text: ' First sentence.' },
    { start: 3, end: 4, text: ' Same paragraph.' },
    { start: 34, end: 36, text: ' New paragraph.' },
    { start: 40, end: 41, text: ' More text.' },
  ]), 'First sentence. Same paragraph.\n\nNew paragraph. More text.');
  assert.equal(formatTranscript([]), '');
});

test('audio names avoid collisions and legacy UUID files still resolve', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-names-'));
  try {
    loadLibrary(root);
    assert.equal(availableAudioName(root, 'recording', true), 'recording_1');
    fs.writeFileSync(path.join(root, 'audio/recording_1.wav'), '');
    assert.equal(availableAudioName(root, 'recording', true), 'recording_2');
    fs.writeFileSync(path.join(root, 'audio/meeting.wav.partial'), '');
    assert.equal(availableAudioName(root, 'meeting'), 'meeting_2');
    assert.equal(audioPath(root, { id: 'legacy' }), path.join(root, 'audio/legacy.wav'));
    assert.equal(audioPath(root, { id: 'new', audioFile: 'recording_1.wav' }), path.join(root, 'audio/recording_1.wav'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('transcript text files preserve paragraphs, update in place, and avoid collisions', () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'transnote-text-'));
 try {
  fs.writeFileSync(path.join(root,'recording_1.txt'),'User document');
  const clip={id:'test',audioFile:'recording_1.opus',transcript:'First paragraph.\n\nSecond paragraph.'};
  const file=writeTranscript(root,clip);
  assert.equal(clip.transcriptFile,'recording_1_2.txt');
  assert.equal(fs.readFileSync(path.join(root,'recording_1.txt'),'utf8'),'User document');
  assert.equal(fs.readFileSync(file,'utf8'),'First paragraph.\n\nSecond paragraph.\n');
  clip.transcript='Regenerated text.';
  assert.equal(writeTranscript(root,clip),file);
  assert.equal(fs.readFileSync(file,'utf8'),'Regenerated text.\n');
  clip.transcript='';writeTranscript(root,clip);assert.equal(fs.statSync(file).size,0);
  assert.equal(fs.readdirSync(root).some(name=>name.endsWith('.tmp')),false);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
