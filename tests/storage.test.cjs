const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { wavHeader, atomicJSON, loadLibrary } = require('../electron/storage.cjs');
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
