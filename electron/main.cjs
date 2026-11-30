const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { wavHeader, atomicJSON, loadLibrary } = require('./storage.cjs');
// Select the Linux display backend before Electron initializes.
if (process.platform === 'linux' && !app.commandLine.hasSwitch('ozone-platform')) {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
}
protocol.registerSchemesAsPrivileged([{ scheme: 'transnote', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let win, settings, library, recording, worker, pending = new Map(), queued = 0, closing = false;
const deleting = new Set();
const configFile = () => path.join(app.getPath('userData'), 'settings.json');
const save = () => atomicJSON(path.join(settings.outputDirectory, 'library.json'), library);
const publish = () => { if (win && !win.isDestroyed()) win.webContents.send('state', { settings, library, recording: recording?.id || null, queued, paused: !!recording?.paused }); };
function pythonWorker() {
  if (worker) return worker;
  const child = spawn(settings.pythonPath || 'python3', [path.join(__dirname, '../backend/transcribe.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  const fail = message => { if (worker === child) worker = null; for (const task of pending.values()) task.reject(new Error(message)); pending.clear(); };
  child.on('error', err => fail(`Cannot start Python: ${err.message}`));
  child.on('exit', code => fail(`Python worker exited (${code}). ${errors}`));
  child.stdin.on('error', () => {});
  return child;
}
function transcribe(file, model) {
  return new Promise((resolve, reject) => {
    const child = pythonWorker(), id = randomUUID();
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, file, model }) + '\n');
  });
}
function enqueue(clip, file, offset = 0, temporary = false) {
  queued++; clip.status = 'Transcribing'; save(); publish();
  transcribe(file, clip.model).then(result => {
    clip.segments.push(...result.segments.map(s => ({ ...s, start: s.start + offset, end: s.end + offset })));
    clip.transcript = clip.segments.map(s => s.text.trim()).join(' ');
    clip.error = null;
    clip.transcribedAt = new Date().toISOString();
  }).catch(err => { clip.error = err.message; }).finally(() => {
    if (temporary) { try { fs.unlinkSync(file); } catch {} }
    queued--; clip.jobs = Math.max(0, (clip.jobs || 1) - 1);
    clip.status = clip.jobs || (clip.vadPending && recording?.id !== clip.id) ? 'Transcribing' : clip.error ? 'Error' : recording?.id === clip.id ? 'Recording' : 'Ready';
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
  const file = path.join(os.tmpdir(), `transnote-${randomUUID()}.wav`);
  fs.writeFileSync(file, Buffer.concat([wavHeader(pcm.length, rec.rate), pcm]));
  rec.clip.jobs = (rec.clip.jobs || 0) + 1; enqueue(rec.clip, file, start / rec.rate, true);
}
function startVAD(rec) {
  rec.clip.vadPending = true;
  const child = spawn(settings.pythonPath || 'python3', [path.join(__dirname, '../backend/live_vad.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    rec.clip.status = rec.clip.jobs ? 'Transcribing' : rec.clip.error ? 'Error' : recording?.id === rec.id ? 'Recording' : 'Ready';
    save(); publish();
  });
}
function finishRecording() {
  if (!recording) return;
  const rec = recording; recording = null;
  fs.writeSync(rec.fd, wavHeader(rec.bytes, rec.rate), 0, 44, 0); fs.fsyncSync(rec.fd); fs.closeSync(rec.fd);
  rec.clip.name = 'Untitled recording';
  rec.clip.duration = rec.bytes / (rec.rate * 2); rec.clip.status = 'Ready';
  if (rec.clip.mode === 'live') rec.vad?.stdin.end();
  else if (rec.clip.mode === 'bulk') { rec.clip.jobs = 1; enqueue(rec.clip, rec.file); }
  if (rec.clip.jobs || rec.clip.vadPending) rec.clip.status = 'Transcribing';
  save(); publish();
}
app.whenReady().then(() => {
  const projectPython = path.join(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  settings = { outputDirectory: path.join(app.getPath('documents'), 'TransNote'), pythonPath: fs.existsSync(projectPython) ? projectPython : 'python3' };
  if (fs.existsSync(configFile())) settings = { ...settings, ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) };
  library = loadLibrary(settings.outputDirectory);
  for (const clip of library.clips) if (['Recording', 'Transcribing'].includes(clip.status)) { clip.status = 'Interrupted'; clip.jobs = 0; clip.vadPending = false; }
  save();
  protocol.handle('transnote', request => {
    const id = new URL(request.url).pathname.slice(1);
    const clip = library.clips.find(c => c.id === id);
    if (!clip) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(path.join(settings.outputDirectory, 'audio', clip.id + '.wav')).href, { headers: request.headers });
  });
  win = new BrowserWindow({ width: 1260, height: 850, minWidth: 950, minHeight: 650, backgroundColor: '#f7f8fa', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (recording && !closing) { event.preventDefault(); win.webContents.send('prepare-close'); }
    else finishRecording();
  });
});
ipcMain.handle('close', () => { closing = true; finishRecording(); win.close(); });
ipcMain.handle('state', () => ({ settings, library, recording: recording?.id || null, queued, paused: !!recording?.paused }));
ipcMain.handle('choose-directory', async () => {
  if (recording || library.clips.some(c => c.vadPending) || queued || deleting.size) throw new Error('Finish recording and transcription before changing libraries.');
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  if (!result.canceled) { const root = result.filePaths[0]; const next = loadLibrary(root); settings.outputDirectory = root; library = next; atomicJSON(configFile(), settings); publish(); }
});
ipcMain.handle('python', (_, value) => {
  if (recording || library.clips.some(c => c.vadPending) || queued) throw new Error('Wait until recording and transcription finish.');
  settings.pythonPath = String(value).trim() || 'python3'; worker?.kill(); worker = null; atomicJSON(configFile(), settings); publish();
});
ipcMain.handle('start', (_, options) => {
  if (recording) throw new Error('Already recording.');
  if (!['tiny.en', 'small.en'].includes(options.model) || !['live', 'bulk', 'disabled'].includes(options.mode)) throw new Error('Invalid recording settings.');
  const rate = Number(options.rate); if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new Error('Invalid audio sample rate.');
  const id = randomUUID(), file = path.join(settings.outputDirectory, 'audio', id + '.wav');
  const clip = { id, name: 'Recording…', folder: options.folder || '', tags: [], createdAt: new Date().toISOString(), duration: 0, model: options.model, mode: options.mode, status: 'Recording', transcript: '', segments: [] };
  const fd = fs.openSync(file, 'w'); fs.writeSync(fd, wavHeader(0, rate));
  recording = { id, file, fd, rate, bytes: 0, paused: false, clip };
  if (clip.mode === 'live') startVAD(recording);
  library.clips.unshift(clip); save(); publish(); return id;
});
ipcMain.handle('pcm', (_, data) => {
  if (!recording || recording.paused) return;
  const rec = recording, b = Buffer.from(data);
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
  if (paused && recording.vad && !recording.vad.stdin.destroyed) recording.vad.stdin.write(JSON.stringify({ flush: true }) + '\n');
  publish();
});
ipcMain.handle('stop', () => finishRecording());
ipcMain.handle('edit', (_, { id, name, tags, folder }) => {
  const clip = library.clips.find(c => c.id === id); if (!clip) throw new Error('Clip not found.');
  clip.name = String(name).trim() || clip.name; clip.tags = [...new Set(tags.map(t => String(t).trim()).filter(Boolean))]; clip.folder = String(folder || ''); save(); publish();
});
ipcMain.handle('folder', (_, name) => { name = String(name).trim(); if (name && !library.folders.includes(name)) library.folders.push(name); save(); publish(); });
ipcMain.handle('delete', async (_, id) => {
  const clip = library.clips.find(c => c.id === id);
  if (!clip) throw new Error('Recording not found.');
  if (recording?.id === id || clip.jobs || clip.vadPending) throw new Error('Wait until recording and transcription finish before deleting.');
  const root = settings.outputDirectory;
  const result = await dialog.showMessageBox(win, {
    type: 'warning', title: 'Delete recording?',
    message: `Delete “${clip.name}”?`,
    detail: 'The audio file will move to Trash. Its transcript and tags will be removed from this library.',
    buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0, noLink: true
  });
  if (result.response !== 1) return false;
  if (settings.outputDirectory !== root || !library.clips.includes(clip)) throw new Error('The library changed. Try again.');
  if (recording?.id === id || clip.jobs || clip.vadPending || deleting.has(id)) throw new Error('This recording is busy. Try again when it finishes.');
  const file = path.join(root, 'audio', clip.id + '.wav');
  deleting.add(id);
  try {
    if (fs.existsSync(file)) await shell.trashItem(file);
    library.clips = library.clips.filter(c => c.id !== id);
    save(); publish(); return true;
  } finally { deleting.delete(id); }
});
ipcMain.handle('retry', (_, { id, model }) => {
  const clip = library.clips.find(c => c.id === id); if (!clip || recording?.id === id || clip.jobs || clip.vadPending || deleting.has(id)) throw new Error('This clip is busy.');
  if (!['tiny.en', 'small.en'].includes(model)) throw new Error('Invalid model.');
  clip.model = model; clip.segments = []; clip.transcript = ''; clip.jobs = 1;
  enqueue(clip, path.join(settings.outputDirectory, 'audio', id + '.wav'));
});
app.on('before-quit', () => { finishRecording(); worker?.kill(); });
app.on('window-all-closed', () => app.quit());
