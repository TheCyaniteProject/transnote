const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

test('disabled recording saves audio without Python; manual generation and regeneration work', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-flow-'));
  const handlers = new Map();
  let ready, spawned = 0, calls = 0, confirmation = 0, trashFailure = false, confirmations = 0;
  class Window {
    constructor() { this.webContents = { send() {}, setWindowOpenHandler() {}, on() {} }; }
    isDestroyed() { return false; }
    loadFile() {}
    on() {}
  }
  const electron = {
    app: { getPath: () => root, commandLine: { hasSwitch: () => false, appendSwitch() {} }, whenReady: () => ({ then: fn => { ready = fn; } }), on() {} },
    BrowserWindow: Window, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} }, dialog: { showMessageBox: async (_, options) => { confirmations++; assert.equal(options.defaultId, 0); return { response: confirmation }; } }, net: {},
    shell: { trashItem: async file => { if (trashFailure) throw new Error('Trash unavailable'); fs.unlinkSync(file); } }
  };
  const spawn = () => {
    spawned++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.stdin.write = line => {
      const request = JSON.parse(line); calls++;
      queueMicrotask(() => child.stdout.emit('data', JSON.stringify({ id: request.id, segments: [{ start: 0, end: 1, text: `Result ${calls}` }] }) + '\n'));
    };
    return child;
  };
  try {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8'), {
      __dirname: path.join(__dirname, '../electron'), Buffer, process: { platform: 'linux' }, Response,
      require: name => name === 'electron' ? electron : name === 'node:child_process' ? { spawn } : name === './storage.cjs' ? require('../electron/storage.cjs') : require(name)
    });
    ready();
    const invoke = (name, data) => handlers.get(name)(null, data);
    const id = invoke('start', { mode: 'disabled', model: 'tiny.en', rate: 16000 });
    invoke('pcm', Buffer.alloc(32000));
    invoke('pause', true);
    assert.equal(invoke('state').paused, true);
    invoke('pcm', Buffer.alloc(32000));
    invoke('pause', false);
    assert.equal(invoke('state').paused, false);
    await assert.rejects(invoke('delete', id), /finish/);
    assert.equal(confirmations, 0);
    invoke('stop');
    assert.equal(spawned, 0);
    let clip = invoke('state').library.clips[0];
    assert.equal(clip.status, 'Ready'); assert.equal(clip.transcript, '');
    const audio = fs.readFileSync(path.join(root, 'TransNote/audio', id + '.wav'));
    assert.equal(audio.readUInt32LE(40), 32000);
    invoke('retry', { id, model: 'small.en' });
    assert.throws(() => invoke('retry', { id, model: 'tiny.en' }), /busy/);
    await assert.rejects(invoke('delete', id), /finish/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clip.transcript, 'Result 1'); assert.ok(clip.transcribedAt);
    assert.equal(clip.model, 'small.en'); assert.equal(clip.status, 'Ready');
    invoke('retry', { id, model: 'tiny.en' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clip.transcript, 'Result 2'); assert.equal(clip.segments.length, 1);
    assert.equal(spawned, 1); assert.equal(invoke('state').queued, 0);
    const file = path.join(root, 'TransNote/audio', id + '.wav');
    assert.equal(await invoke('delete', id), false);
    assert.equal(invoke('state').library.clips.length, 1); assert.ok(fs.existsSync(file));
    confirmation = 1; trashFailure = true;
    await assert.rejects(invoke('delete', id), /Trash unavailable/);
    assert.equal(invoke('state').library.clips.length, 1); assert.ok(fs.existsSync(file));
    trashFailure = false;
    assert.equal(await invoke('delete', id), true);
    assert.equal(invoke('state').library.clips.length, 0); assert.equal(fs.existsSync(file), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'TransNote/library.json'))).clips.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
