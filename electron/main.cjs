const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { wavHeader, atomicJSON, loadLibrary, formatTranscript, audioPath, availableAudioName, writeTranscript } = require('./storage.cjs');
const { initializeRuntime, listModels, modelSizes, pythonEnvironment } = require('./runtime.cjs');
const { readCatalog, validId } = require('./model-catalog.cjs');
const projectRoot = path.resolve(__dirname, '..');
const runtime = initializeRuntime(projectRoot, app);
const installedModels = () => listModels(runtime.models);
const pythonExecutable = () => {
  const value = settings.pythonPath || 'python3';
  return !path.isAbsolute(value) && /[\\/]/.test(value) ? path.resolve(projectRoot, value) : value;
};
// Select the Linux display backend before Electron initializes.
if (process.platform === 'linux' && !app.commandLine.hasSwitch('ozone-platform')) {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
}
protocol.registerSchemesAsPrivileged([{ scheme: 'transnote', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let win, settings, library, recording, worker, pending = new Map(), queued = 0, closing = false;
const deleting = new Set();
let importing = false;
let importContext = null;
const conversionProcesses = new Set();
const outputJobs = new Map();
let modelDownload = null, modelDownloadProcess = null, modelRemoving = null;
const configFile = () => path.join(app.getPath('userData'), 'settings.json');
const save = () => atomicJSON(path.join(settings.outputDirectory, 'library.json'), library);
function catalogState() {
  try { return { modelCatalog: readCatalog(projectRoot), catalogError: null }; }
  catch (error) { return { modelCatalog: [], catalogError: `Cannot read model-catalog.json: ${error.message}` }; }
}
function synchronizeModels() {
  const models = installedModels();
  if (!models.length) { settings.mode = 'disabled'; settings.model = ''; settings.regenerationModel = ''; }
  else {
    if (!models.includes(settings.model)) settings.model = models[0];
    if (!models.includes(settings.regenerationModel)) settings.regenerationModel = settings.model;
  }
  atomicJSON(configFile(), settings);
  return models;
}
const snapshot = () => ({ settings, models: installedModels(), modelSizes: modelSizes(runtime.models), ...catalogState(), modelDownload, modelRemoving, library, recording: recording?.id || null, queued, paused: !!recording?.paused, importing });
const publish = () => { if (win && !win.isDestroyed()) win.webContents.send('state', snapshot()); };

function exportExistingTranscripts() {
  for (const clip of library.clips) {
    if ((clip.transcript || clip.transcribedAt) && (!clip.transcriptFile || !fs.existsSync(path.join(settings.outputDirectory, path.basename(clip.transcriptFile))))) {
      try { writeTranscript(settings.outputDirectory, clip); }
      catch (error) { clip.error = `Could not save transcript text: ${error.message}`; }
    }
  }
}
function pythonWorker() {
  if (worker) return worker;
  const child = spawn(pythonExecutable(), [path.join(__dirname, '../backend/transcribe.py')], { stdio: ['pipe', 'pipe', 'pipe'], cwd: projectRoot, env: pythonEnvironment(runtime, pythonExecutable()) });
  worker = child;
  let output = '', errors = '';
  child.stderr.on('data', b => { errors = (errors + b.toString()).slice(-6000); });
  child.stdout.on('data', b => {
    output += b.toString();
    let pos;
    while ((pos = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, pos); output = output.slice(pos + 1);
      try { const result = JSON.parse(line); const task = pending.get(result.id); if (task) { pending.delete(result.id); result.error ? task.reject(new Error(result.error)) : task.resolve(result); } } catch {}
    }
  });
  const fail = message => { if (worker !== child) return; worker = null; for (const task of pending.values()) task.reject(new Error(message)); pending.clear(); };
  child.on('error', err => fail(`Cannot start Python: ${err.message}`));
  child.on('exit', code => fail(`Python worker exited (${code}). ${errors}`));
  child.stdin.on('error', () => {});
  return child;
}
function transcribe(file, model, device) {
  return new Promise((resolve, reject) => {
    const child = pythonWorker(), id = randomUUID();
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, file, model, device }) + '\n');
  });
}
function enqueue(clip, file, offset = 0, temporary = false) {
  queued++; clip.device = settings.device || 'cpu'; clip.status = 'Transcribing'; save(); publish();
  transcribe(file, clip.model, settings.device || 'cpu').then(result => {
    clip.segments.push(...result.segments.map(s => ({ ...s, start: s.start + offset, end: s.end + offset })));
    clip.transcript = formatTranscript(clip.segments);
    clip.transcribedAt = new Date().toISOString();
    writeTranscript(settings.outputDirectory, clip);
    clip.error = null;
  }).catch(err => { clip.error = err.message; }).finally(() => {
    if (temporary) { try { fs.unlinkSync(file); } catch {} }
    queued--; clip.jobs = Math.max(0, (clip.jobs || 1) - 1);
    clip.status = clip.formatPending ? 'Finalizing' : clip.jobs || (clip.vadPending && recording?.id !== clip.id) ? 'Transcribing' : clip.error ? 'Error' : recording?.id === clip.id ? 'Recording' : 'Ready';
    save(); publish();
  });
}
function liveChunk(rec, start, end) {
  start = Math.max(rec.lastSpeechEnd || 0, Math.floor(start));
  end = Math.min(Math.floor(end), rec.bytes / 2);
  if (end <= start) return;
  const pcm = Buffer.alloc((end - start) * 2);
  const fd = fs.openSync(rec.file, 'r');
  try { fs.readSync(fd, pcm, 0, pcm.length, 44 + start * 2); } finally { fs.closeSync(fd); }
  rec.lastSpeechEnd = end;
  const file = path.join(runtime.temp, `transnote-${randomUUID()}.wav`);
  fs.writeFileSync(file, Buffer.concat([wavHeader(pcm.length, rec.rate), pcm]));
  rec.clip.jobs = (rec.clip.jobs || 0) + 1; enqueue(rec.clip, file, start / rec.rate, true);
}
function startVAD(rec) {
  rec.clip.vadPending = true;
  rec.vadDone = new Promise(resolve => { rec.finishVAD = resolve; });
  const child = spawn(pythonExecutable(), [path.join(__dirname, '../backend/live_vad.py')], { stdio: ['pipe', 'pipe', 'pipe'], cwd: projectRoot, env: pythonEnvironment(runtime, pythonExecutable()) });
  rec.vad = child;
  let output = '', errors = '';
  child.stdout.on('data', data => {
    output += data.toString();
    let newline;
    while ((newline = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, newline); output = output.slice(newline + 1);
      try { const span = JSON.parse(line); liveChunk(rec, span.start, span.end); }
      catch (error) { rec.clip.error = `Live transcription: ${error.message}`; save(); publish(); }
    }
  });
  child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-4000); });
  const fail = message => { rec.clip.error = message; save(); publish(); };
  child.on('error', error => fail(`Cannot start voice detection: ${error.message}`));
  child.stdin.on('error', error => fail(`Voice detection stopped: ${error.message}`));
  child.on('close', code => {
    rec.clip.vadPending = false;
    if (code !== 0) rec.clip.error = `Voice detection failed. ${errors}`;
    rec.finishVAD();
    rec.clip.status = rec.clip.formatPending ? 'Finalizing' : rec.clip.jobs ? 'Transcribing' : rec.clip.error ? 'Error' : recording?.id === rec.id ? 'Recording' : 'Ready';
    save(); publish();
  });
}
function launchOpusRecorder(rec, recovery = false) {
  const child = spawn(pythonExecutable(), [path.join(__dirname, '../backend/record_opus.py'), rec.file, rec.recoveryDirectory, String(rec.clip.opusBitrate || 24), recovery ? 'recover' : rec.clip.mode], { stdio: ['pipe','pipe','pipe'], cwd: projectRoot, env: pythonEnvironment(runtime, pythonExecutable()) });
  rec.encoder = child;
  let readyResolve, readyReject, doneResolve, doneReject;
  rec.encoderReady = new Promise((resolve,reject) => { readyResolve = resolve; readyReject = reject; });
  rec.encoderDone = new Promise((resolve,reject) => { doneResolve = resolve; doneReject = reject; });
  rec.encoderReady.catch(() => {}); rec.encoderDone.catch(() => {});
  let output = '', errors = '', failure = '', finished;
  child.stdout.on('data', data => {
    output += data.toString(); let newline;
    while ((newline = output.indexOf('\n')) >= 0) {
      const line = output.slice(0,newline); output = output.slice(newline+1);
      try {
        const event = JSON.parse(line);
        if (event.event === 'ready') readyResolve();
        if (event.event === 'error') failure = event.error;
        if (event.event === 'progress') { rec.clip.duration = event.duration; save(); publish(); }
        if (event.event === 'finished') { finished = event; readyResolve(); }
        if (event.event === 'speech' && rec.clip.mode === 'live') {
          const file = path.resolve(event.file);
          if (!file.startsWith(path.resolve(runtime.temp) + path.sep) || !file.endsWith('.wav')) throw new Error('Invalid live audio spool path.');
          rec.clip.jobs = (rec.clip.jobs || 0) + 1; enqueue(rec.clip,file,event.offset,true);
        }
      } catch (error) { failure = error.message; }
    }
  });
  child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-4000); });
  const fail = error => { readyReject(error); doneReject(error); };
  child.on('error', fail); child.stdin.on('error', error => { failure = error.message; });
  child.on('close', code => {
    rec.clip.vadPending = false;
    if (code === 0 && finished) doneResolve(finished);
    else {
      const error = new Error(failure || errors || 'Opus encoder stopped unexpectedly.');
      fail(error);
      rec.clip.outputError = `Direct Opus recording was interrupted: ${error.message}. Restart the app to recover the saved audio.`;
      rec.clip.status = 'Interrupted'; rec.clip.name = rec.defaultName || path.parse(rec.clip.audioFile).name;
      if (recording === rec) recording = null;
      save(); publish();
    }
  });
  return rec.encoderReady;
}
function finishStreamingOpus(rec, recovery = false) {
  if (outputJobs.has(rec.clip.id)) return outputJobs.get(rec.clip.id);
  const clip = rec.clip;
  clip.formatPending = true; clip.status = 'Finalizing'; save(); publish();
  const job = (async () => {
    try {
      const result = await rec.encoderDone;
      clip.duration = result.duration; clip.silencedSeconds = result.silencedSeconds || 0;
      clip.streamFinalized = true; clip.formatPending = false; clip.vadPending = false; clip.outputError = null;
      save();
      fs.rmSync(rec.recoveryDirectory,{recursive:true,force:true});
      if (clip.mode === 'bulk' && (!recovery || !clip.transcribedAt)) { clip.jobs = 1; enqueue(clip,rec.file); }
    } catch (error) { clip.outputError = `Opus recording needs recovery: ${error.message}. Saved audio and checkpoints have been kept.`; }
    finally {
      clip.formatPending = false;
      clip.status = clip.jobs ? 'Transcribing' : clip.outputError || clip.error ? 'Error' : 'Ready';
      outputJobs.delete(clip.id); save(); publish();
    }
  })();
  outputJobs.set(clip.id,job); return job;
}
function recoverStreamingOpus(clip) {
  clip.name = clip.name === 'Recording…' ? path.parse(clip.audioFile).name : clip.name;
  const rec = {clip,file:audioPath(settings.outputDirectory,clip),recoveryDirectory:path.join(runtime.temp,path.basename(clip.recoveryDirectory)),defaultName:clip.name};
  launchOpusRecorder(rec,true);
  return finishStreamingOpus(rec,true);
}
function sendOpusPCM(rec, buffer) {
  const stream = rec.encoder.stdin;
  if (stream.destroyed) throw new Error('Opus recorder is no longer running.');
  if (stream.write(JSON.stringify({pcm:buffer.toString('base64'),rate:rec.rate})+'\n')) return;
  return new Promise((resolve,reject) => {
    const clean = () => { stream.off('drain',drain); stream.off('error',failed); stream.off('close',closed); };
    const drain = () => {clean();resolve();};
    const failed = error => {clean();reject(error);};
    const closed = () => failed(new Error('Opus recorder stopped.'));
    stream.once('drain',drain); stream.once('error',failed); stream.once('close',closed);
  });
}
function finalizeOutput(rec) {
  if (outputJobs.has(rec.clip.id)) return outputJobs.get(rec.clip.id);
  const clip = rec.clip, root = settings.outputDirectory;
  clip.formatPending = true; clip.status = 'Finalizing'; save(); publish();
  const job = (async () => {
    try {
      await rec.vadDone;
      const finalAudioFile = clip.finalAudioFile || path.parse(clip.audioFile).name + '.opus';
      const target = path.join(root, 'audio', path.basename(finalAudioFile));
      const result = await convertAudio(rec.file, target, clip.opusBitrate || 24);
      clip.audioFile = finalAudioFile;
      clip.silencedSeconds = result.silencedSeconds || 0;
      clip.formatPending = false; clip.outputError = null;
      save();
      // Commit the library before removing the recovery WAV.
      try { fs.unlinkSync(rec.file); } catch { /* An open playback handle may keep the recovery file locked. */ }
      if (clip.mode === 'bulk') { clip.jobs = 1; enqueue(clip, target); }
    } catch (error) {
      clip.outputError = `Could not create Opus output: ${error.message}. The original WAV has been kept.`;
    } finally {
      clip.formatPending = false;
      clip.status = clip.jobs ? 'Transcribing' : clip.error || clip.outputError ? 'Error' : 'Ready';
      outputJobs.delete(clip.id); save(); publish();
    }
  })();
  outputJobs.set(clip.id, job); return job;
}
function finishRecording() {
  if (!recording) return;
  const rec = recording; recording = null;
  if (rec.clip.streamingOpus) {
    rec.clip.name = rec.defaultName;
    rec.encoder.stdin.end();
    return finishStreamingOpus(rec);
  }
  fs.writeSync(rec.fd, wavHeader(rec.bytes, rec.rate), 0, 44, 0); fs.fsyncSync(rec.fd); fs.closeSync(rec.fd);
  rec.clip.name = rec.defaultName;
  rec.clip.duration = rec.bytes / (rec.rate * 2); rec.clip.status = 'Ready';
  if (rec.clip.mode === 'live') rec.vad?.stdin.end();
  if (rec.clip.outputFormat === 'opus') return finalizeOutput(rec);
  if (rec.clip.mode === 'bulk') { rec.clip.jobs = 1; enqueue(rec.clip, rec.file); }
  if (rec.clip.jobs || rec.clip.vadPending) rec.clip.status = 'Transcribing';
  save(); publish();
}
app.whenReady().then(() => {
  const projectPython = path.join(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  settings = { outputDirectory: path.join(app.getPath('documents'), 'TransNote'), audioDeviceId: 'default', outputFormat: 'opus', opusBitrate: 24, device: 'cpu', model: 'tiny.en', mode: 'live', pythonPath: fs.existsSync(projectPython) ? path.relative(projectRoot, projectPython) : 'python3' };
  if (fs.existsSync(configFile())) settings = { ...settings, ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) };
  if (!installedModels().includes(settings.model)) settings.model = installedModels().includes('tiny.en') ? 'tiny.en' : installedModels()[0] || '';
  if (!installedModels().includes(settings.regenerationModel)) settings.regenerationModel = settings.model;
  if (path.isAbsolute(settings.pythonPath) && settings.pythonPath.startsWith(projectRoot + path.sep)) settings.pythonPath = path.relative(projectRoot, settings.pythonPath);
  if (/[\\/]\.venv[\\/]/.test(settings.pythonPath) && !fs.existsSync(settings.pythonPath) && fs.existsSync(projectPython)) settings.pythonPath = path.relative(projectRoot, projectPython);
  if (!['live', 'bulk', 'disabled'].includes(settings.mode)) settings.mode = 'live';
  if (!installedModels().length) settings.mode = 'disabled';
  if (!['opus', 'wav'].includes(settings.outputFormat)) settings.outputFormat = 'opus';
  if (![16, 24, 32, 48, 64].includes(settings.opusBitrate)) settings.opusBitrate = 24;
  atomicJSON(configFile(), settings);
  library = loadLibrary(settings.outputDirectory);
  exportExistingTranscripts();
  for (const clip of library.clips) if (['Recording', 'Transcribing', 'Finalizing'].includes(clip.status)) { clip.status = 'Interrupted'; clip.jobs = 0; clip.vadPending = false; }
  save();
  protocol.handle('transnote', request => {
    const id = new URL(request.url).pathname.slice(1);
    const clip = library.clips.find(c => c.id === id);
    if (!clip) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(audioPath(settings.outputDirectory, clip)).href, { headers: request.headers });
  });
  win = new BrowserWindow({ width: 1260, height: 850, minWidth: 950, minHeight: 650, backgroundColor: '#f7f8fa', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  for (const clip of library.clips) {
    if (clip.streamingOpus && !clip.streamFinalized && clip.recoveryDirectory) recoverStreamingOpus(clip);
    else if (clip.formatPending && clip.outputFormat === 'opus') finalizeOutput({ clip, file: audioPath(settings.outputDirectory, clip) });
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (recording && !closing) { event.preventDefault(); win.webContents.send('prepare-close'); }
    else finishRecording();
  });
});
ipcMain.handle('close', () => { closing = true; finishRecording(); win.close(); });
ipcMain.handle('state', () => snapshot());
ipcMain.handle('choose-directory', async () => {
  if (outputJobs.size || importing || recording || library.clips.some(c => c.vadPending) || queued || deleting.size) throw new Error('Finish recording and transcription before changing libraries.');
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  if (!result.canceled) { const root = result.filePaths[0]; const next = loadLibrary(root); settings.outputDirectory = root; library = next; exportExistingTranscripts(); save(); atomicJSON(configFile(), settings); publish(); }
});
function convertAudio(source, target, bitrate = settings.opusBitrate || 24) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable(), [path.join(__dirname, '../backend/import_audio.py'), source, target, String(bitrate)], { stdio: ['ignore', 'pipe', 'pipe'], cwd: projectRoot, env: pythonEnvironment(runtime, pythonExecutable()) });
    conversionProcesses.add(child);
    let output = '', errors = '';
    child.stdout.on('data', data => { output = (output + data.toString()).slice(-8000); });
    child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => {
      conversionProcesses.delete(child);
      try {
        const result = JSON.parse(output);
        if (code !== 0 || result.error) throw new Error(result.error || errors || 'Audio conversion failed.');
        resolve(result);
      } catch (error) { reject(new Error(errors || error.message)); }
    });
  });
}
ipcMain.handle('import-audio', async (_, folder) => {
  if (modelRemoving) throw new Error('Wait for the model uninstall to finish.');
  if (importing) throw new Error('An import is already running.');
  importing = true; importContext = {folder: library.folders.includes(folder) ? folder : '', clip: null}; publish();
  const errors = [], imported = [];
  try {
    const result = await dialog.showOpenDialog(win, {
      title: 'Import audio', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff', 'aif', 'wma', 'webm', 'mp4'] }, { name: 'All files', extensions: ['*'] }]
    });
    if (result.canceled) return { imported, errors };
    for (const source of result.filePaths) {
      const name = availableAudioName(settings.outputDirectory, path.parse(source).name);
      const clip = { id: randomUUID(), audioFile: name + '.' + settings.outputFormat, outputFormat: settings.outputFormat, opusBitrate: settings.opusBitrate, name, folder: importContext.folder, tags: [], createdAt: new Date().toISOString(), duration: 0, model: settings.model, mode: settings.mode === 'disabled' ? 'disabled' : 'bulk', status: 'Ready', transcript: '', segments: [] };
      importContext.clip = clip;
      const target = audioPath(settings.outputDirectory, clip);
      try {
        fs.closeSync(fs.openSync(target, 'wx'));
        const converted = await convertAudio(source, target);
        clip.duration = converted.duration;
        clip.silencedSeconds = converted.silencedSeconds || 0;
        library.clips.unshift(clip);
        try { save(); } catch (error) { library.clips = library.clips.filter(c => c !== clip); fs.rmSync(target, { force: true }); throw error; }
        imported.push(clip.id); publish();
        if (clip.mode === 'bulk') { clip.jobs = 1; enqueue(clip, target); }
      } catch (error) {
        if (!library.clips.includes(clip)) { fs.rmSync(target, { force: true }); fs.rmSync(target + '.partial', { force: true }); }
        errors.push(`${path.basename(source)}: ${error.message}`);
      }
    }
    return { imported, errors };
  } finally { importing = false; importContext = null; publish(); }
});
ipcMain.handle('refresh-models', () => {
  if (!recording) synchronizeModels();
  publish(); return installedModels();
});
ipcMain.handle('install-model', async (_, id) => {
  if (modelDownload || modelRemoving) throw new Error('Wait for the current model operation to finish.');
  const model = readCatalog(projectRoot).find(entry => entry.id === id);
  if (!model) throw new Error('This model is not in model-catalog.json. Refresh the model list.');
  if (fs.existsSync(path.join(runtime.models, id))) throw new Error(`models/${id}/ already exists. Refresh models or remove its incomplete folder first.`);
  modelDownload = { id, completed: 0, total: null }; publish();
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(pythonExecutable(), [path.join(__dirname, '../backend/download_model.py'), runtime.models, model.id, model.repository, model.revision], { stdio: ['ignore', 'pipe', 'pipe'], cwd: projectRoot, env: { ...pythonEnvironment(runtime, pythonExecutable()), HF_HUB_OFFLINE: '0', TRANSFORMERS_OFFLINE: '0' } });
      modelDownloadProcess = child;
      let output = '', errors = '', failure = '', installed = false;
      child.stdout.on('data', data => {
        output += data.toString(); let newline;
        while ((newline = output.indexOf('\n')) >= 0) {
          const line = output.slice(0, newline); output = output.slice(newline + 1);
          try {
            const event = JSON.parse(line);
            if (event.event === 'progress' && modelDownload?.id === id) { modelDownload = { id, completed: event.completed, total: event.total }; publish(); }
            if (event.event === 'error') failure = event.error;
            if (event.event === 'installed') installed = true;
          } catch {}
        }
      });
      child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-4000); });
      child.on('error', reject);
      child.on('close', code => {
        modelDownloadProcess = null;
        if (code === 0 && installed && installedModels().includes(id)) resolve();
        else reject(new Error(failure || errors || 'Model download was interrupted. Try again to resume.'));
      });
    });
    synchronizeModels(); return true;
  } finally { modelDownload = null; publish(); }
});
ipcMain.handle('uninstall-model', async (_, id) => {
  if (!validId(id) || !installedModels().includes(id)) throw new Error('Installed model not found.');
  const busy = () => recording || queued || importing || outputJobs.size || modelDownload || library.clips.some(clip => clip.vadPending);
  if (modelRemoving || busy()) throw new Error('Finish recording, transcription, and model downloads before uninstalling.');
  modelRemoving = id; publish();
  try {
    const result = await dialog.showMessageBox(win, { type: 'warning', title: 'Uninstall model?', message: `Uninstall ${id}?`, detail: 'This removes the model files from this project. Saved audio and transcripts will be kept.', buttons: ['Cancel', 'Uninstall'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return false;
    if (busy()) throw new Error('The app is busy. Try again when it finishes.');
    if (worker) {
      const child = worker; worker = null;
      await new Promise(resolve => {
        child.once('exit', resolve); child.once('error', resolve);
        if (!child.kill()) resolve();
      });
    }
    await fs.promises.rm(path.join(runtime.models, id), { recursive: true });
    synchronizeModels(); return true;
  } finally { modelRemoving = null; publish(); }
});
ipcMain.handle('output-settings', (_, { outputFormat, opusBitrate }) => {
  if (!['opus', 'wav'].includes(outputFormat) || ![16, 24, 32, 48, 64].includes(opusBitrate)) throw new Error('Invalid audio output settings.');
  if (recording || importing || outputJobs.size) throw new Error('Finish recording and audio conversion before changing output settings.');
  settings.outputFormat = outputFormat; settings.opusBitrate = opusBitrate;
  atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('audio-device', (_, id) => {
  if (recording) throw new Error('Finish recording before changing microphones.');
  if (typeof id !== 'string' || !id || id.length > 1024) throw new Error('Invalid microphone.');
  settings.audioDeviceId = id; atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('regeneration-model', (_, model) => {
  if (!installedModels().includes(model)) throw new Error('Invalid model.');
  settings.regenerationModel = model; atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('transcription-settings', (_, { model, mode }) => {
  if ((mode !== 'disabled' && !installedModels().includes(model)) || !['live', 'bulk', 'disabled'].includes(mode)) throw new Error('Invalid transcription settings.');
  if (recording) throw new Error('Finish recording before changing transcription settings.');
  settings.model = model; settings.mode = mode;
  atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('device', (_, device) => {
  if (!['cpu', 'cuda'].includes(device)) throw new Error('Invalid transcription device.');
  if (outputJobs.size || importing || recording || queued || library.clips.some(c => c.vadPending)) throw new Error('Finish recording and transcription before changing acceleration.');
  settings.device = device; atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('python', (_, value) => {
  if (modelDownload || modelRemoving || outputJobs.size || importing || recording || library.clips.some(c => c.vadPending) || queued) throw new Error('Wait until recording and transcription finish.');
  const selected = String(value).trim() || path.relative(projectRoot, path.join(projectRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  settings.pythonPath = path.isAbsolute(selected) && selected.startsWith(projectRoot + path.sep) ? path.relative(projectRoot, selected) : selected; worker?.kill(); worker = null; atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('start', (_, options) => {
  if (modelRemoving) throw new Error('Wait for the model uninstall to finish.');
  if (recording) throw new Error('Already recording.');
  if ((options.mode !== 'disabled' && !installedModels().includes(options.model)) || !['live', 'bulk', 'disabled'].includes(options.mode)) throw new Error('Invalid recording settings.');
  const rate = Number(options.rate); if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new Error('Invalid audio sample rate.');
  const id = randomUUID(), defaultName = availableAudioName(settings.outputDirectory, 'recording', true);
  const audioFile = defaultName + '.' + settings.outputFormat, file = path.join(settings.outputDirectory, 'audio', audioFile);
  const clip = { id, audioFile, outputFormat: settings.outputFormat, opusBitrate: settings.opusBitrate, finalAudioFile: defaultName + '.' + settings.outputFormat, name: 'Recording…', folder: options.folder || '', tags: [], createdAt: new Date().toISOString(), duration: 0, model: options.model, mode: options.mode, status: 'Recording', transcript: '', segments: [] };
  if (clip.outputFormat === 'opus') {
    clip.streamingOpus = true; clip.streamFinalized = false; clip.recoveryDirectory = `opus-${id}`;
    clip.vadPending = clip.mode === 'live';
    fs.closeSync(fs.openSync(file,'wx'));
    recording = {id,file,rate,bytes:0,paused:false,defaultName,clip,recoveryDirectory:path.join(runtime.temp,clip.recoveryDirectory)};
    const rec = recording;
    library.clips.unshift(clip); save();
    return launchOpusRecorder(rec).then(() => { publish(); return id; });
  }
  const fd = fs.openSync(file, 'w'); fs.writeSync(fd, wavHeader(0, rate));
  recording = { id, file, fd, rate, bytes: 0, paused: false, defaultName, clip };
  if (clip.mode === 'live') startVAD(recording);
  library.clips.unshift(clip); save(); publish(); return id;
});
ipcMain.handle('pcm', (_, data) => {
  if (!recording || recording.paused) return;
  if (data?.id && data.id !== recording.id) return;
  const rec = recording, b = Buffer.from(data?.pcm || data);
  if (rec.clip.streamingOpus) {
    rec.bytes += b.length; rec.clip.duration = rec.bytes / (rec.rate*2);
    return sendOpusPCM(rec,b);
  }
  // RIFF WAV is limited to 4 GiB. Finalize safely before reaching that limit.
  if (rec.bytes + b.length > 0xffffff00) { finishRecording(); return; }
  fs.writeSync(rec.fd, b); rec.bytes += b.length; rec.clip.duration = rec.bytes / (rec.rate * 2);
  if (rec.clip.mode === 'live' && !rec.vad.stdin.destroyed) rec.vad.stdin.write(JSON.stringify({ pcm: b.toString('base64'), rate: rec.rate }) + '\n');
  // Keep a valid header on disk even if the process is interrupted.
  fs.writeSync(rec.fd, wavHeader(rec.bytes, rec.rate), 0, 44, 0);
});
ipcMain.handle('pause', (_, paused) => {
  if (!recording) return;
  recording.paused = !!paused;
  if (paused && recording.encoder && !recording.encoder.stdin.destroyed) recording.encoder.stdin.write(JSON.stringify({flush:true})+'\n');
  if (paused && recording.vad && !recording.vad.stdin.destroyed) recording.vad.stdin.write(JSON.stringify({ flush: true }) + '\n');
  publish();
});
ipcMain.handle('stop', () => finishRecording());
ipcMain.handle('edit', (_, { id, name, tags, folder }) => {
  const clip = library.clips.find(c => c.id === id); if (!clip) throw new Error('Clip not found.');
  clip.name = String(name).trim() || clip.name; clip.tags = [...new Set(tags.map(t => String(t).trim()).filter(Boolean))]; clip.folder = String(folder || ''); save(); publish();
});
ipcMain.handle('move-clip', (_, { id, folder }) => {
  const clip = library.clips.find(c => c.id === id);
  if (!clip) throw new Error('Recording not found.');
  if (typeof folder !== 'string' || (folder && !library.folders.includes(folder))) throw new Error('Folder not found.');
  if (deleting.has(id)) throw new Error('This recording is being deleted.');
  clip.folder = folder; save(); publish();
});
ipcMain.handle('rename-folder', (_, { oldName, newName }) => {
  if (!library.folders.includes(oldName)) throw new Error('Folder not found.');
  if (typeof newName !== 'string' || !newName.trim()) throw new Error('Enter a folder name.');
  newName = newName.trim();
  if (newName === oldName) return;
  if (library.folders.includes(newName)) throw new Error('A folder with that name already exists.');
  library.folders = library.folders.map(name => name === oldName ? newName : name);
  for (const clip of library.clips) if (clip.folder === oldName) clip.folder = newName;
  if (importContext) {
    if (importContext.folder === oldName) importContext.folder = newName;
    if (importContext.clip?.folder === oldName) importContext.clip.folder = newName;
  }
  save(); publish();
});
ipcMain.handle('folder', (_, name) => { name = String(name).trim(); if (name && !library.folders.includes(name)) library.folders.push(name); save(); publish(); });
ipcMain.handle('delete', async (_, id) => {
  const clip = library.clips.find(c => c.id === id);
  if (!clip) throw new Error('Recording not found.');
  if (recording?.id === id || clip.jobs || clip.vadPending || clip.formatPending) throw new Error('Wait until recording and transcription finish before deleting.');
  const root = settings.outputDirectory;
  const result = await dialog.showMessageBox(win, {
    type: 'warning', title: 'Delete recording?',
    message: `Delete “${clip.name}”?`,
    detail: 'The audio and transcript text files will move to Trash. Its transcript and tags will be removed from this library.',
    buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0, noLink: true
  });
  if (result.response !== 1) return false;
  if (settings.outputDirectory !== root || !library.clips.includes(clip)) throw new Error('The library changed. Try again.');
  if (recording?.id === id || clip.jobs || clip.vadPending || clip.formatPending || deleting.has(id)) throw new Error('This recording is busy. Try again when it finishes.');
  const file = audioPath(root, clip);
  deleting.add(id);
  try {
    const trashed=[];
    try {
      for (const name of [clip.transcriptFile].filter(Boolean)) {
        const textFile=path.join(root,path.basename(name));
        if(fs.existsSync(textFile)){await shell.trashItem(textFile);trashed.push(name);}
      }
      if(fs.existsSync(file))await shell.trashItem(file);
    } catch(error) {
      if(trashed.includes(clip.transcriptFile))writeTranscript(root,clip);
      throw error;
    }
    if (clip.recoveryDirectory) fs.rmSync(path.join(runtime.temp,path.basename(clip.recoveryDirectory)),{recursive:true,force:true});
    library.clips = library.clips.filter(c => c.id !== id);
    save(); publish(); return true;
  } finally { deleting.delete(id); }
});
ipcMain.handle('retry', (_, { id, model }) => {
  const clip = library.clips.find(c => c.id === id); if (!clip || modelRemoving || recording?.id === id || clip.jobs || clip.vadPending || clip.formatPending || deleting.has(id)) throw new Error('This clip is busy.');
  if (!installedModels().includes(model)) throw new Error('Invalid model.');
  clip.model = model; clip.segments = []; clip.transcript = ''; clip.jobs = 1;
  enqueue(clip, audioPath(settings.outputDirectory, clip));
});
let waitingToQuit = false;
app.on('before-quit', event => {
  finishRecording();
  if (outputJobs.size) {
    event.preventDefault();
    if (!waitingToQuit) {
      waitingToQuit = true;
      Promise.allSettled([...outputJobs.values()]).then(() => { waitingToQuit = false; app.quit(); });
    }
    return;
  }
  worker?.kill(); modelDownloadProcess?.kill();
  for (const child of conversionProcesses) child.kill();
});
app.on('window-all-closed', () => app.quit());
