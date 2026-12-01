const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

test('disabled recording saves audio without Python; manual generation and regeneration work', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-flow-'));
  fs.writeFileSync(path.join(root, 'model-catalog.json'), JSON.stringify({models:[{id:'download-test',repository:'owner/test'},{id:'download-fail',repository:'owner/failure'}]}));
  const handlers = new Map();
  const appPaths = new Map();
  for (const name of ['tiny.en', 'small.en']) {
    const folder = path.join(root, 'models', name); fs.mkdirSync(folder, {recursive:true});
    for (const file of ['config.json', 'model.bin', 'tokenizer.json']) fs.writeFileSync(path.join(folder, file), '{}');
  }
  let failConversion = false, failDownload = false, failStreaming = false;
  let requestedDevice, importCanceled = false;
  let importSources = [];
  let ready, spawned = 0, calls = 0, confirmation = 0, trashFailure = false, confirmations = 0;
  class Window {
    constructor() { this.webContents = { send() {}, setWindowOpenHandler() {}, on() {} }; }
    isDestroyed() { return false; }
    loadFile() {}
    on() {}
  }
  const electron = {
    app: { getName: () => 'transnote', getPath: name => appPaths.get(name) || root, setPath: (name, value) => appPaths.set(name, value), commandLine: { hasSwitch: () => false, appendSwitch() {} }, whenReady: () => ({ then: fn => { ready = fn; } }), on() {} },
    BrowserWindow: Window, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} }, dialog: { showOpenDialog: async () => ({ canceled: importCanceled, filePaths: importSources }), showMessageBox: async (_, options) => { confirmations++; assert.equal(options.defaultId, 0); return { response: confirmation }; } }, net: {},
    shell: { trashItem: async file => { if (trashFailure) throw new Error('Trash unavailable'); fs.unlinkSync(file); } }
  };
  const spawn = (_, args) => {
    if (args[0].endsWith('record_opus.py')) {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
      fs.mkdirSync(args[2],{recursive:true});
      child.stdin.write = () => true;
      const finish = () => queueMicrotask(() => {
        if (failStreaming) {child.stdout.emit('data',JSON.stringify({event:'error',error:'Encoder failed'})+'\n');child.emit('close',1);}
        else {fs.writeFileSync(args[1],Buffer.from('OggS'));child.stdout.emit('data',JSON.stringify({event:'finished',duration:1,silencedSeconds:0})+'\n');child.emit('close',0);}
      });
      child.stdin.end = finish;
      if(args[4]==='recover')finish();else queueMicrotask(()=>child.stdout.emit('data',JSON.stringify({event:'ready'})+'\n'));
      return child;
    }
    if (args[0].endsWith('download_model.py')) {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      queueMicrotask(() => {
        if (failDownload) { child.stdout.emit('data', JSON.stringify({event:'error',error:'Download failed'})+'\n'); child.emit('close',1); return; }
        const folder = path.join(args[1], args[2]); fs.mkdirSync(folder,{recursive:true});
        for (const file of ['model.bin','config.json','tokenizer.json']) fs.writeFileSync(path.join(folder,file),'{}');
        child.stdout.emit('data', JSON.stringify({event:'installed',id:args[2]})+'\n'); child.emit('close',0);
      }); return child;
    }
    if (args[0].endsWith('import_audio.py')) {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      queueMicrotask(() => {
        if (failConversion || args[1].includes('bad.mp3')) { child.stdout.emit('data', JSON.stringify({ error: 'Invalid audio' })); child.emit('close', 1); }
        else { fs.writeFileSync(args[2], Buffer.alloc(44)); child.stdout.emit('data', JSON.stringify({ duration: 2, rate: 16000 })); child.emit('close', 0); }
      });
      return child;
    }
    spawned++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.kill = () => {child.emit('exit',0); return true;};
    child.stdin.write = line => {
      const request = JSON.parse(line); requestedDevice = request.device; calls++;
      queueMicrotask(() => child.stdout.emit('data', JSON.stringify({ id: request.id, segments: [{ start: 0, end: 1, text: `Result ${calls}` }] }) + '\n'));
    };
    return child;
  };
  try {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8'), {
      __dirname: path.join(root, 'electron'), Buffer, process: { platform: 'linux' }, Response,
      require: name => name === 'electron' ? electron : name === 'node:child_process' ? { spawn } : name === './storage.cjs' ? require('../electron/storage.cjs') : name === './runtime.cjs' ? require('../electron/runtime.cjs') : name === './model-catalog.cjs' ? require('../electron/model-catalog.cjs') : require(name)
    });
    ready();
    const invoke = (name, data) => handlers.get(name)(null, data);
    assert.deepEqual(Array.from(invoke('state').models).sort(), ['small.en', 'tiny.en']);
    const extra = path.join(root, 'models/distil-large-v3'); fs.mkdirSync(extra);
    for (const file of ['config.json', 'model.bin', 'tokenizer.json']) fs.writeFileSync(path.join(extra, file), '{}');
    assert.ok(invoke('refresh-models').includes('distil-large-v3'));
    invoke('transcription-settings', {model:'distil-large-v3', mode:'bulk'});
    invoke('transcription-settings', {model:'tiny.en', mode:'live'});
    assert.equal(invoke('state').settings.outputFormat, 'opus');
    assert.equal(invoke('state').settings.opusBitrate, 24);
    for (const bitrate of [32, 48, 64]) {
      invoke('output-settings', {outputFormat:'opus', opusBitrate:bitrate});
      ready();
      assert.equal(invoke('state').settings.opusBitrate, bitrate);
    }
    invoke('output-settings', { outputFormat: 'wav', opusBitrate: 16 });
    assert.equal(invoke('state').settings.model, 'tiny.en');
    assert.equal(invoke('state').settings.mode, 'live');
    invoke('transcription-settings', { model: 'small.en', mode: 'disabled' });
    assert.throws(() => invoke('transcription-settings', { model: 'unknown', mode: 'live' }), /Invalid/);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, '.data/userData/settings.json')));
    assert.equal(persisted.model, 'small.en'); assert.equal(persisted.mode, 'disabled');
    invoke('regeneration-model','tiny.en');
    ready();
    assert.equal(invoke('state').settings.model,'small.en');
    assert.equal(invoke('state').settings.regenerationModel,'tiny.en');
    invoke('regeneration-model','distil-large-v3');
    assert.equal(invoke('state').settings.model,'small.en');
    invoke('regeneration-model','tiny.en');
    assert.throws(()=>invoke('regeneration-model','missing'),/Invalid model/);
    invoke('audio-device','usb-microphone-test');
    ready();
    assert.equal(invoke('state').settings.audioDeviceId,'usb-microphone-test');
    const id = invoke('start', { mode: 'disabled', model: 'tiny.en', rate: 16000 });
    assert.throws(() => invoke('audio-device','other-microphone'), /Finish recording/);
    assert.throws(() => invoke('transcription-settings', { model: 'tiny.en', mode: 'bulk' }), /Finish/);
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
    assert.equal(clip.name, 'recording_1'); assert.equal(clip.audioFile, 'recording_1.wav');
    invoke('folder', 'Work & Notes');
    invoke('edit', {id, name:clip.name, tags:['idea'], folder:''});
    invoke('move-clip', {id, folder:'Work & Notes'});
    assert.equal(clip.folder,'Work & Notes');
    assert.equal(clip.tags[0],'idea'); assert.equal(clip.name,'recording_1');
    invoke('folder', 'Existing');
    assert.throws(()=>invoke('rename-folder',{oldName:'Work & Notes',newName:'Existing'}),/already exists/);
    assert.throws(()=>invoke('rename-folder',{oldName:'Work & Notes',newName:'  '}),/Enter/);
    invoke('rename-folder',{oldName:'Work & Notes',newName:'  Renamed notes  '});
    assert.equal(clip.folder,'Renamed notes');
    assert.ok(invoke('state').library.folders.includes('Renamed notes'));
    assert.equal(clip.tags[0],'idea');
    invoke('rename-folder',{oldName:'Renamed notes',newName:'Work & Notes'});
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'TransNote/library.json'))).clips[0].folder,'Work & Notes');
    assert.throws(()=>invoke('move-clip',{id,folder:'missing'}),/Folder not found/);
    assert.throws(()=>invoke('move-clip',{id:'missing',folder:'Work & Notes'}),/Recording not found/);
    const audio = fs.readFileSync(path.join(root, 'TransNote/audio', invoke('state').library.clips[0].audioFile));
    assert.equal(audio.readUInt32LE(40), 32000);
    invoke('device', 'cuda');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.data/userData/settings.json'))).device, 'cuda');
    invoke('retry', { id, model: 'small.en' });
    assert.equal(requestedDevice, 'cuda');
    assert.throws(() => invoke('device', 'cpu'), /Finish/);
    assert.throws(() => invoke('retry', { id, model: 'tiny.en' }), /busy/);
    await assert.rejects(invoke('delete', id), /finish/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clip.transcript, 'Result 1'); assert.ok(clip.transcribedAt);
    assert.equal(fs.readFileSync(path.join(root,'TransNote',clip.transcriptFile),'utf8'),'Result 1\n');
    assert.equal(clip.model, 'small.en'); assert.equal(clip.status, 'Ready');
    invoke('device', 'cpu');
    invoke('retry', { id, model: 'tiny.en' });
    assert.equal(requestedDevice, 'cpu');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clip.transcript, 'Result 2'); assert.equal(clip.segments.length, 1);
    assert.equal(fs.readFileSync(path.join(root,'TransNote',clip.transcriptFile),'utf8'),'Result 2\n');
    assert.equal(spawned, 1); assert.equal(invoke('state').queued, 0);
    const file = path.join(root, 'TransNote/audio', invoke('state').library.clips[0].audioFile);
    assert.equal(await invoke('delete', id), false);
    assert.equal(invoke('state').library.clips.length, 1); assert.ok(fs.existsSync(file));
    confirmation = 1; trashFailure = true;
    await assert.rejects(invoke('delete', id), /Trash unavailable/);
    assert.equal(invoke('state').library.clips.length, 1); assert.ok(fs.existsSync(file));
    trashFailure = false;
    assert.equal(await invoke('delete', id), true);
    assert.equal(invoke('state').library.clips.length, 0); assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(root,'TransNote',clip.transcriptFile)),false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'TransNote/library.json'))).clips.length, 0);
    // Re-run initialization with the saved configuration, as a fresh session does.
    ready();
    assert.equal(invoke('state').settings.model, 'small.en');
    assert.equal(invoke('state').settings.mode, 'disabled');
    assert.equal(invoke('state').settings.device, 'cpu');
    assert.equal(invoke('state').settings.outputFormat, 'wav');
    assert.equal(invoke('state').settings.opusBitrate, 16);
    invoke('output-settings', { outputFormat: 'opus', opusBitrate: 24 });
    const opusId = await invoke('start', { mode: 'disabled', model: 'tiny.en', rate: 16000 });
    invoke('pcm', Buffer.alloc(32000));
    const saving = invoke('stop');
    assert.equal(invoke('state').library.clips[0].formatPending, true);
    assert.throws(() => invoke('output-settings', { outputFormat: 'wav', opusBitrate: 16 }), /Finish/);
    await saving;
    const opusClip = invoke('state').library.clips[0];
    assert.equal(opusClip.id, opusId); assert.equal(opusClip.audioFile, 'recording_1.opus');
    assert.equal(opusClip.formatPending, false); assert.equal(opusClip.status, 'Ready');
    assert.ok(fs.existsSync(path.join(root, 'TransNote/audio/recording_1.opus')));
    assert.equal(fs.existsSync(path.join(root, 'TransNote/audio/recording_1.wav')), false);
    await invoke('delete', opusId);
    // A failed encoder must leave the original WAV playable and retryable.
    const failedId = await invoke('start', { mode: 'disabled', model: 'tiny.en', rate: 16000 });
    invoke('pcm', Buffer.alloc(32000));
    failStreaming = true;
    await invoke('stop'); failStreaming = false;
    const failedClip = invoke('state').library.clips[0];
    assert.ok(failedClip.outputError.includes('checkpoints have been kept'));
    assert.equal(failedClip.audioFile, 'recording_1.opus');
    assert.ok(fs.existsSync(path.join(root,'.data/tmp',failedClip.recoveryDirectory)));
    // Persist an interrupted finalization, then simulate reopening the app.
    failedClip.formatPending = true; failedClip.status = 'Finalizing';
    fs.writeFileSync(path.join(root, 'TransNote/library.json'), JSON.stringify(invoke('state').library));
    ready();
    await new Promise(resolve => setImmediate(resolve));
    const recovered = invoke('state').library.clips[0];
    assert.equal(recovered.formatPending, false); assert.equal(recovered.outputError, null);
    assert.equal(recovered.audioFile, 'recording_1.opus');
    assert.equal(recovered.streamFinalized,true);
    assert.equal(fs.existsSync(path.join(root, 'TransNote/audio/recording_1.wav')), false);
    await invoke('delete', failedId);
    invoke('output-settings', { outputFormat: 'wav', opusBitrate: 16 });
    importCanceled = true;
    assert.equal((await invoke('import-audio', '')).imported.length, 0);
    importCanceled = false; importSources = ['/source/meeting.mp3', '/source/meeting.mp3', '/source/bad.mp3'];
    invoke('folder', 'Imported');
    const imports = await invoke('import-audio', 'Imported');
    assert.equal(imports.imported.length, 2); assert.equal(imports.errors.length, 1);
    assert.equal(invoke('state').importing, false);
    const importedClips = invoke('state').library.clips;
    assert.deepEqual(Array.from(importedClips, c => c.audioFile).sort(), ['meeting.wav', 'meeting_2.wav']);
    assert.ok(importedClips.every(c => c.folder === 'Imported' && c.duration === 2 && c.jobs !== 1));
    assert.equal(fs.existsSync(path.join(root, 'TransNote/audio/bad.wav')), false);
    invoke('transcription-settings', { model: 'tiny.en', mode: 'bulk' });
    importSources = ['/source/automatic.mp3'];
    await invoke('import-audio', '');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(invoke('state').library.clips[0].transcript);
    importSources = ['/source/renaming-import.mp3'];
    const inFlight = invoke('import-audio','Imported');
    invoke('rename-folder',{oldName:'Imported',newName:'Renamed imports'});
    await inFlight;
    assert.equal(invoke('state').library.clips[0].folder,'Renamed imports');
    await new Promise(resolve=>setImmediate(resolve));
    ready();
    assert.equal(invoke('state').settings.mode, 'bulk');
    await assert.rejects(invoke('install-model', '../escape'), /not in/);
    const installation = invoke('install-model', 'download-test');
    assert.equal(invoke('state').modelDownload.id, 'download-test');
    await assert.rejects(invoke('install-model', 'download-fail'), /current model operation/);
    await installation;
    assert.ok(invoke('state').models.includes('download-test'));
    assert.equal(invoke('state').modelDownload, null);
    failDownload = true;
    await assert.rejects(invoke('install-model','download-fail'), /Download failed/);
    assert.equal(invoke('state').modelDownload, null); failDownload = false;
    const savedNotes = invoke('state').library.clips.length;
    confirmation = 0; assert.equal(await invoke('uninstall-model','download-test'),false);
    assert.ok(invoke('state').models.includes('download-test'));
    confirmation = 1; assert.equal(await invoke('uninstall-model','download-test'),true);
    assert.equal(invoke('state').models.includes('download-test'),false);
    assert.equal(invoke('state').library.clips.length,savedNotes);
    for (const name of Array.from(invoke('state').models)) await invoke('uninstall-model',name);
    assert.equal(invoke('state').settings.mode,'disabled');
    const config = JSON.parse(fs.readFileSync(path.join(root,'.data/userData/settings.json')));
    config.mode = 'live'; fs.writeFileSync(path.join(root,'.data/userData/settings.json'),JSON.stringify(config));
    ready();
    assert.equal(invoke('state').models.length,0);
    assert.equal(invoke('state').settings.mode,'disabled');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
