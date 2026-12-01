const $ = id => document.getElementById(id);
const api = window.transnote;
let state, folder = '', selected, stream, context, capture, source, startedAt = 0, busy = false, analyser, waveformFrame, liveId, paused = false, pauseStarted = 0, pausedTime = 0;
let startupModelsChecked = false;
let draggedClip = null, deferredState = null, renamingFolder = null;
const CLIP_DRAG_TYPE = 'application/x-transnote-clip';
let pcmQueue = Promise.resolve(), captured = [], capturedBytes = 0;
const duration = seconds => { const s = Math.floor(seconds || 0); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':'); };
const escapeHTML = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const controlIcons = {
  play: '<path d="M8 5v14l11-7Z" fill="currentColor"/>',
  pause: '<path d="M6 5h4v14H6zM14 5h4v14h-4z" fill="currentColor"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor"/>',
  up: '<path d="m6 15 6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  down: '<path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
};
function setControlIcon(id, icon, label) {
  const button = $(id);
  button.classList.add('icon-button');
  if (button.dataset.icon !== icon) {
    button.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">${controlIcons[icon]}</svg>`;
    button.dataset.icon = icon;
  }
  button.title = label; button.setAttribute('aria-label', label);
}
let audioInputs = [];
function renderAudioDevices() {
  const chosen = state?.settings.audioDeviceId || 'default';
  const entries = [{id:'default', label:'System default microphone'}, ...audioInputs.filter(device => device.deviceId && device.deviceId !== 'default').map((device,index) => ({id:device.deviceId,label:device.label || `Microphone ${index+1}`}))];
  if (!entries.some(device => device.id === chosen)) entries.push({id:chosen,label:'Previously selected microphone (unavailable)'});
  const markup = entries.map(device => `<option value="${escapeHTML(device.id)}">${escapeHTML(device.label)}</option>`).join('');
  updateStableHTML($('audio-device'), markup);
  $('audio-device').value = chosen;
  $('audio-device').disabled = $('refresh-audio-devices').disabled = !!state?.recording;
}
async function refreshAudioDevices(requestPermission = false) {
  try {
    if (requestPermission && !state?.recording) {
      const permission = await navigator.mediaDevices.getUserMedia({audio:true});
      permission.getTracks().forEach(track => track.stop());
    }
    audioInputs = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
    renderAudioDevices();
    $('audio-device-status').textContent = audioInputs.length ? '' : 'No microphones detected. Connect a microphone and try Detect microphones.';
  } catch (err) { $('audio-device-status').textContent = err.message || 'Microphone access was not granted.'; }
}

function error(err) {
  const message = err.message || String(err);
  $('error').textContent = message; $('error').hidden = false;
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    let notice = dialog.querySelector('.dialog-error');
    if (!notice) { notice = document.createElement('p'); notice.className = 'dialog-error'; notice.setAttribute('role', 'alert'); dialog.append(notice); }
    notice.textContent = message;
  }
}
async function command(name, data) { try { return await api.invoke(name, data); } catch (err) { error(err); throw err; } }
function transcriptContent(clip) {
  return clip?.transcript || (clip?.segments || []).map(segment => segment.text.trim()).join(' ');
}
function transcriptText(clip) {
  const text = transcriptContent(clip);
  if (text) return text;
  if (clip.jobs || clip.status === 'Transcribing') return 'Generating...';
  return clip.transcribedAt && !clip.error ? 'No speech detected.' : 'Transcription not generated.';
}
function updateModelWarnings() {
  const cpu = (state?.settings.device || 'cpu') === 'cpu';
  for (const [id, model, enabled] of [
    ['model-warning', $('model').value, true],
    ['retry-model-warning', $('retry-model').value, true]
  ]) {
    const warning = $(id);
    warning.hidden = !enabled || !cpu || (state?.modelSizes?.[model] || 0) <= 600000000;
    warning.textContent = warning.hidden ? '' : `${model} is very large and may have issues running on a CPU.`;
  }
}
function updateStableHTML(element, markup) {
  if (element.renderedMarkup === markup) return;
  element.innerHTML = markup;
  element.renderedMarkup = markup;
}
function modelManagerRows(catalog, installed) {
  const changing = !!state.modelDownload || !!state.modelRemoving;
  const inUse = !!state.recording || !!state.queued || !!state.importing || state.library.clips.some(clip => clip.vadPending || clip.formatPending);
  return catalog.map(model => {
    const present = installed.has(model.id);
    const downloading = state.modelDownload?.id === model.id;
    const removing = state.modelRemoving === model.id;
    const sizeMB = present ? (state.modelSizes?.[model.id] || 0) / 1000000 : model.sizeMB;
    const size = sizeMB ? ` · ${Math.round(sizeMB)} MB` : '';
    const warning = (state.settings.device || 'cpu') === 'cpu' && sizeMB > 600 ? '<p class="model-warning">May have issues running on a CPU.</p>' : '';
    return `<div class="model-row"><div><strong>${escapeHTML(model.id)}</strong><span class="model-size">${present ? 'Installed' : 'Download'}${escapeHTML(size)}</span><p>${escapeHTML(model.description || '')}</p>${warning}</div><button data-model-action="${present ? 'uninstall-model' : 'install-model'}" data-model-id="${escapeHTML(model.id)}" ${changing || (present && inUse) ? 'disabled' : ''} class="${present ? 'danger' : ''}">${downloading ? 'Downloading…' : removing ? 'Uninstalling…' : present ? 'Uninstall' : 'Download'}</button></div>`;
  }).join('');
}
function renderModelManager() {
  const installed = new Set(state.models || []);
  const catalog = [...(state.modelCatalog || [])];
  for (const id of installed) if (!catalog.some(entry=>entry.id===id)) catalog.push({id,description:'Manually installed model'});
  const rows = modelManagerRows(catalog,installed);
  for (const id of ['setup-models','settings-models']) updateStableHTML($(id),rows || '<p class="help">No speech models listed. Edit model-catalog.json and refresh.</p>');
  const progress = state.modelDownload ? `<p>Downloading ${escapeHTML(state.modelDownload.id)}…</p><progress aria-label="Model download in progress"></progress>` : state.modelRemoving ? `<p>Uninstalling ${escapeHTML(state.modelRemoving)}…</p>` : '';
  const catalogError = state.catalogError ? `<p class="dialog-error">${escapeHTML(state.catalogError)}</p>` : '';
  for (const id of ['setup-model-progress','settings-model-progress']) updateStableHTML($(id),catalogError + progress);
  if (!startupModelsChecked) { startupModelsChecked=true; if(!installed.size)$('model-setup').showModal(); }
  if (installed.size && $('model-setup').open) $('model-setup').close();
}

async function modelAction(event) {
  const button = event.target.closest('[data-model-action]');
  if (!button || button.disabled) return;
  for (const notice of document.querySelectorAll('dialog[open] > .dialog-error')) notice.remove();
  await command(button.dataset.modelAction, button.dataset.modelId).catch(() => {});
}
$('setup-models').onclick = modelAction;
$('settings-models').onclick = modelAction;
$('skip-model-setup').onclick = () => $('model-setup').close();
function render(next) {
  if (draggedClip) { deferredState = next; return; }
  state = next;
  $('import-audio').disabled = !!state.importing;
  $('import-audio').textContent = state.importing ? 'Importing…' : 'Import audio';
  $('count').textContent = state.library.clips.length;
  $('view-title').textContent = folder || 'All notes';
  $('all').classList.toggle('active', !folder);
  $('folders').innerHTML = state.library.folders.map(f => `<div class="folder-row"><button class="nav ${folder === f ? 'active' : ''}" data-folder="${escapeHTML(f)}"><svg class="folder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/></svg><span>${escapeHTML(f)}</span></button><button class="rename-folder" data-rename-folder="${escapeHTML(f)}" aria-label="Rename ${escapeHTML(f)}" title="Rename folder">✎</button></div>`).join('');
  const query = $('search').value.trim().toLowerCase();
  const clips = state.library.clips.filter(c => (!folder || c.folder === folder) && `${c.name} ${c.tags.join(' ')} ${c.transcript}`.toLowerCase().includes(query));
  $('visible-count').textContent = clips.length;
  $('notes').innerHTML = clips.map(c => `<article class="note" draggable="true" data-clip-id="${escapeHTML(c.id)}"><button class="note-open" data-id="${c.id}"><span class="note-icon">≋</span><span class="note-body"><div class="note-title">${escapeHTML(c.name)}</div><div class="note-preview">${escapeHTML(c.error ? 'Transcription needs attention. Open to retry.' : transcriptText(c))}</div><div class="note-info">${new Date(c.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${escapeHTML(c.folder || 'Unfiled')} ${c.tags.map(t => `<span class="tag">${escapeHTML(t)}</span>`).join('')}</div></span><span class="note-time">${duration(c.duration)}<br><br>${escapeHTML(c.status)}</span></button><button class="delete-recording danger" data-delete="${c.id}" aria-label="Delete ${escapeHTML(c.name)}" ${state.recording === c.id || c.jobs || c.vadPending || c.formatPending ? 'disabled' : ''}>Delete</button></article>`).join('');
  $('empty').hidden = clips.length > 0;
  $('empty').querySelector('h2').textContent = query ? 'No matching notes.' : 'No notes yet.';
  $('queue').textContent = state.queued ? `${state.queued} transcription section${state.queued === 1 ? '' : 's'} queued` : '';
  if (state.recording) setControlIcon('record', 'stop', 'Stop recording');
  else {
    $('record').classList.remove('icon-button'); delete $('record').dataset.icon;
    $('record').innerHTML = '<span>●</span> Start recording';
    $('record').setAttribute('aria-label', 'Start recording'); $('record').title = 'Start recording';
  }
  renderAudioDevices();
  const modelOptions = (state.models || []).map(name => `<option value="${escapeHTML(name)}">${escapeHTML(name)}</option>`).join('');
  $('model').innerHTML = $('retry-model').innerHTML = modelOptions;
  $('model').value = state.settings.model || '';
  $('retry-model').value = state.settings.regenerationModel || '';
  $('record').disabled = busy || (!state.recording && state.settings.mode !== 'disabled' && !state.models?.length);

  $('mode').value = state.settings.mode || 'live';
  $('mode').disabled = !!state.recording;
  for (const option of $('mode').options) option.disabled = !state.models?.length && option.value !== 'disabled';
  $('model').disabled = !!state.recording || $('mode').value === 'disabled' || !state.models?.length;
  renderLivePanel();
  $('output-path').textContent = state.settings.outputDirectory;
  $('output-format').value = state.settings.outputFormat || 'opus';
  $('opus-bitrate').value = String(state.settings.opusBitrate || 24);
  $('output-format').disabled = !!state.recording || !!state.importing || state.library.clips.some(c => c.formatPending);
  $('opus-bitrate-setting').hidden = $('output-format').value !== 'opus';
  $('opus-bitrate').disabled = $('output-format').disabled || $('opus-bitrate-setting').hidden;
  for (const id of ['transcription-device', 'recording-device', 'detail-device']) {
    $(id).checked = state.settings.device === 'cuda';
    $(id).disabled = !!state.importing || !!state.recording || !!state.queued || state.library.clips.some(c => c.vadPending || c.formatPending);
  }
  if (selected && !state.library.clips.some(c => c.id === selected)) {
    $('player').pause(); $('player').removeAttribute('src'); $('player').load();
    $('detail').close(); selected = null;
  }
  if (selected && $('detail').open) updateTranscript();
  updateModelWarnings();
  renderModelManager();
  if (!state.recording && stream && !busy) releaseCapture();
}
function updateTranscript() {
  const clip = state.library.clips.find(c => c.id === selected); if (!clip) return;
  $('detail-meta').textContent = `${new Date(clip.createdAt).toLocaleString()} · ${duration(clip.duration)} · ${clip.model} · ${clip.status}`;
  $('detail-error').textContent = clip.outputError || clip.error || '';
  $('retry').disabled = !state.models?.length || !!clip.jobs || !!clip.vadPending || !!clip.formatPending || state.recording === clip.id;
  $('edit-name').disabled = state.recording === clip.id;
  $('delete-note').disabled = state.recording === clip.id || !!clip.jobs || !!clip.vadPending || !!clip.formatPending;
  $('retry').textContent = 'Generate Transcription';
  $('retry-model').disabled = $('retry').disabled;
  updatePlayback();
  $('transcript').textContent = transcriptText(clip);
  $('copy-transcript').disabled = !transcriptContent(clip).trim();
  updateModelWarnings();
}
let copyFeedbackTimer;
function openNote(id) {
  clearTimeout(copyFeedbackTimer); $('copy-transcript').textContent = 'Copy';
  seeking = false; selected = id; const clip = state.library.clips.find(c => c.id === id);
  $('edit-name').value = clip.name; $('edit-tags').value = clip.tags.join(', ');
  $('edit-folder').innerHTML = '<option value="">Unfiled</option>' + state.library.folders.map(f => `<option>${escapeHTML(f)}</option>`).join('');
  $('edit-folder').value = clip.folder; $('retry-model').value = state.settings.regenerationModel || '';
  $('player').pause();
  $('player').src = `transnote://audio/${id}`; updateTranscript(); $('detail').showModal();
}
function flushPCM() {
  if (!capturedBytes) return;
  const combined = new Uint8Array(capturedBytes); let offset = 0;
  for (const b of captured) { combined.set(new Uint8Array(b), offset); offset += b.byteLength; }
  captured = []; capturedBytes = 0;
  const id = state?.recording;
  if (!id) return;
  pcmQueue = pcmQueue.then(() => api.invoke('pcm', {id, pcm:combined.buffer})).catch(err => { error(err); });
}
async function releaseCapture() {
  capture?.disconnect(); source?.disconnect(); stream?.getTracks().forEach(t => t.stop());
  if (context && context.state !== 'closed') await context.close();
  cancelAnimationFrame(waveformFrame);
  stream = context = capture = source = analyser = null;
}
async function toggleRecording() {
  if (busy) return; busy = true; $('record').disabled = true; $('error').hidden = true;
  try {
    if (state.recording) {
      await releaseCapture(); flushPCM(); await pcmQueue; await command('stop');
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...(state.settings.audioDeviceId && state.settings.audioDeviceId !== 'default' ? {deviceId: {exact: state.settings.audioDeviceId}} : {}), channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      context = new AudioContext({ sampleRate: 16000 });
      await context.audioWorklet.addModule('capture-worklet.js');
      source = context.createMediaStreamSource(stream); capture = new AudioWorkletNode(context, 'capture');
      capture.port.onmessage = event => { captured.push(event.data); capturedBytes += event.data.byteLength; if (capturedBytes >= 4096) flushPCM(); };
      const recordingId = await command('start', { folder, model: $('model').value, mode: $('mode').value, rate: context.sampleRate });
      captured = []; capturedBytes = 0;
      startedAt = Date.now(); paused = false; pausedTime = 0;
      if ($('mode').value === 'live') liveId = recordingId;
      analyser = context.createAnalyser(); analyser.fftSize = 2048;
      source.connect(analyser); source.connect(capture); capture.connect(context.destination); await context.resume();
      renderLivePanel(); drawWaveform();
    }
  } catch (err) { error(['NotFoundError', 'OverconstrainedError'].includes(err.name) ? new Error('Microphone unavailable. Choose an audio input device in Settings.') : err); await releaseCapture(); if (state?.recording) await command('stop').catch(() => {}); }
  finally { busy = false; $('record').disabled = false; renderLivePanel(); }
}
function renderLivePanel() {
  if (!liveId && state.recording) {
    const active = state.library.clips.find(c => c.id === state.recording);
    if (active?.mode === 'live') liveId = active.id;
  }
  const clip = state.library.clips.find(c => c.id === liveId);
  const active = state.recording === liveId && !!liveId;
  const visible = !!clip && (active || clip.jobs || clip.vadPending || clip.formatPending);
  $('live-panel').hidden = !visible;
  document.querySelector('main').classList.toggle('has-live-panel', !!visible);
  if (!clip) return;
  $('live-pause').disabled = $('live-stop').disabled = !active || busy;
  setControlIcon('live-pause', paused ? 'play' : 'pause', paused ? 'Resume recording' : 'Pause recording');
  $('live-pause').setAttribute('aria-label', paused ? 'Resume recording' : 'Pause recording');
  const text = clip.transcript || '';
  const output = $('live-transcript');
  if (output.textContent !== text) {
    const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    output.textContent = text;
    if (nearBottom) output.scrollTop = output.scrollHeight;
  }
  $('live-status').textContent = clip.outputError || clip.error || (clip.formatPending ? 'Saving Opus…' : paused && active ? 'Paused' : clip.jobs ? 'Transcribing…' : active ? 'Listening…' : 'Finishing…');
}
function drawWaveform() {
  const canvas = $('live-waveform');
  if (!analyser || !context || $('live-panel').hidden) return;
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, canvas.clientWidth), height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext('2d'); ctx.setTransform(ratio, 0, 0, ratio, 0, 0); ctx.clearRect(0, 0, width, height);
  const samples = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(samples);
  ctx.lineWidth = 1.5; ctx.strokeStyle = paused ? '#a2adb8' : '#567f9b'; ctx.beginPath();
  for (let x = 0; x < width; x++) {
    const sample = paused ? 0 : samples[Math.floor(x / width * samples.length)];
    const y = height / 2 + sample * height * 0.45;
    if (!x) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke(); waveformFrame = requestAnimationFrame(drawWaveform);
}
async function togglePause() {
  if (busy || !context || !state.recording) return;
  busy = true;
  try {
    if (!paused) {
      await context.suspend(); flushPCM(); await pcmQueue; await command('pause', true);
      paused = true; pauseStarted = Date.now();
    } else {
      await command('pause', false); await context.resume();
      pausedTime += Date.now() - pauseStarted; paused = false;
    }
  } catch (err) { error(err); }
  finally { busy = false; renderLivePanel(); }
}
$('live-expand').onclick = () => {
  const transcript = $('live-transcript');
  const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
  const expanded = $('live-panel').classList.toggle('expanded');
  setControlIcon('live-expand', expanded ? 'down' : 'up', expanded ? 'Collapse transcript' : 'Expand transcript');
  $('live-expand').setAttribute('aria-expanded', String(expanded));
  $('live-expand').setAttribute('aria-label', expanded ? 'Collapse transcript' : 'Expand transcript');
  if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
};
$('live-pause').onclick = togglePause;
$('live-stop').onclick = toggleRecording;
let playbackFrame;
let seeking = false;
function playbackDuration() {
  const clip = state?.library.clips.find(c => c.id === selected);
  // Use the persisted PCM duration rather than Chromium's changing stream estimate.
  if (Number.isFinite(clip?.duration) && clip.duration > 0) return clip.duration;
  return Number.isFinite($('player').duration) ? $('player').duration : 0;
}
function updatePlayback() {
  const player = $('player');
  const total = playbackDuration();
  const position = Math.max(0, Math.min(player.currentTime || 0, total));
  const activeRecording = (!!selected && state?.recording === selected) || !!state?.library.clips.find(c => c.id === selected)?.formatPending;
  $('playback-seek').max = total;
  if (!seeking) $('playback-seek').value = position;
  $('playback-seek').disabled = total <= 0 || player.readyState < 1 || activeRecording;
  $('play-pause').disabled = total <= 0 || activeRecording;
  setControlIcon('play-pause', player.paused ? 'play' : 'pause', player.paused ? 'Play recording' : 'Pause recording');
  $('play-pause').setAttribute('aria-label', player.paused ? 'Play recording' : 'Pause recording');
  $('playback-current').textContent = duration(seeking ? Number($('playback-seek').value) : position);
  $('playback-duration').textContent = duration(total);
  $('playback-seek').setAttribute('aria-valuetext', `${duration(position)} of ${duration(total)}`);
}
function animatePlayback() {
  updatePlayback();
  if (!$('player').paused && $('detail').open) playbackFrame = requestAnimationFrame(animatePlayback);
}
$('play-pause').onclick = () => {
  if ($('player').paused) $('player').play().catch(error);
  else $('player').pause();
};
$('playback-seek').oninput = () => {
  seeking = true;
  $('playback-current').textContent = duration(Number($('playback-seek').value));
};
$('playback-seek').onchange = () => {
  $('player').currentTime = Number($('playback-seek').value);
  seeking = false; updatePlayback();
};
for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'seeking', 'seeked', 'ended', 'emptied', 'pause']) {
  $('player').addEventListener(event, updatePlayback);
}
$('player').addEventListener('play', () => { cancelAnimationFrame(playbackFrame); animatePlayback(); });
$('player').addEventListener('pause', () => cancelAnimationFrame(playbackFrame));
$('player').addEventListener('error', () => error(new Error('Unable to play this recording.')));
$('record').onclick = toggleRecording;
function saveTranscriptionSettings() {
  updateModelWarnings();
  $('model').disabled = !!state.recording || $('mode').value === 'disabled' || !state.models?.length;
  command('transcription-settings', { model: $('model').value, mode: $('mode').value }).catch(() => render(state));
}
$('mode').onchange = saveTranscriptionSettings;
$('model').onchange = saveTranscriptionSettings;
$('import-audio').onclick = async () => {
  try {
    const result = await command('import-audio', folder);
    if (result.errors.length) error(new Error(result.errors.join('\n')));
  } catch {}
};
$('all').onclick = () => { folder = ''; render(state); };
$('folders').onclick = event => {
  const rename = event.target.closest('[data-rename-folder]');
  if (rename) { openFolderDialog(rename.dataset.renameFolder); return; }
  const button = event.target.closest('[data-folder]');
  if (button) { folder = button.dataset.folder; render(state); }
};
$('search').oninput = () => render(state);
function finishClipDrag() {
  draggedClip = null;
  document.querySelectorAll('.dragging,.drop-target').forEach(element => element.classList.remove('dragging', 'drop-target'));
  if (deferredState) { const next = deferredState; deferredState = null; render(next); }
}
function folderDropTarget(event) {
  const target = event.target.closest('[data-folder]');
  return target && $('folders').contains(target) ? target : null;
}
function isClipDrag(event) {
  return draggedClip && Array.from(event.dataTransfer?.types || []).includes(CLIP_DRAG_TYPE);
}
$('notes').addEventListener('dragstart', event => {
  const note = event.target.closest('[data-clip-id]');
  if (!note || event.target.closest('[data-delete]')) { event.preventDefault(); return; }
  draggedClip = note.dataset.clipId;
  event.dataTransfer.setData(CLIP_DRAG_TYPE, draggedClip);
  event.dataTransfer.effectAllowed = 'move';
  note.classList.add('dragging');
});
$('notes').addEventListener('dragend', finishClipDrag);
$('folders').addEventListener('dragover', event => {
  const target = folderDropTarget(event);
  if (!target || !isClipDrag(event)) return;
  event.preventDefault(); event.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.drop-target').forEach(element => { if (element !== target) element.classList.remove('drop-target'); });
  target.classList.add('drop-target');
});
$('folders').addEventListener('dragleave', event => {
  const target = folderDropTarget(event);
  if (target && !target.contains(event.relatedTarget)) target.classList.remove('drop-target');
});
$('folders').addEventListener('drop', async event => {
  const target = folderDropTarget(event);
  if (!target || !isClipDrag(event)) return;
  event.preventDefault();
  const id = event.dataTransfer.getData(CLIP_DRAG_TYPE);
  try {
    if (id !== draggedClip) return;
    await command('move-clip', { id, folder: target.dataset.folder });
  } catch {} finally { finishClipDrag(); }
});

async function deleteNote(id) {
  if (selected === id) $('player').pause();
  await command('delete', id).catch(() => {});
}
$('notes').onclick = e => {
  const deletion = e.target.closest('[data-delete]');
  if (deletion) { deleteNote(deletion.dataset.delete); return; }
  const button = e.target.closest('[data-id]'); if (button) openNote(button.dataset.id);
};
$('delete-note').onclick = () => deleteNote(selected);
$('close-detail').onclick = () => { $('player').pause(); $('detail').close(); };
$('detail').addEventListener('click', event => {
  if (event.target !== $('detail')) return;
  const bounds = $('detail').getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
    $('detail').close();
  }
});
$('detail').addEventListener('close', () => { $('player').pause(); seeking = false; cancelAnimationFrame(playbackFrame); });
$('save-note').onclick = () => command('edit', { id: selected, name: $('edit-name').value, folder: $('edit-folder').value, tags: $('edit-tags').value.split(',') }).catch(() => {});
$('retry-model').onchange = () => {
  updateModelWarnings();
  command('regeneration-model', $('retry-model').value).catch(() => render(state));
};
$('copy-transcript').onclick = async () => {
  const id = selected;
  const text = transcriptContent(state.library.clips.find(clip => clip.id === id));
  if (!text.trim()) return;
  try {
    await navigator.clipboard.writeText(text);
    if (selected !== id) return;
    $('copy-transcript').textContent = 'Copied';
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => { $('copy-transcript').textContent = 'Copy'; }, 1500);
  } catch (err) { error(err); }
};
$('retry').onclick = () => command('retry', { id: selected, model: $('retry-model').value }).catch(() => {});
function openFolderDialog(name = null) {
  renamingFolder = name;
  $('folder-dialog-title').textContent = name === null ? 'New folder' : 'Rename folder';
  $('create-folder').textContent = name === null ? 'Create folder' : 'Save';
  $('folder-name').value = name || '';
  $('folder-dialog').querySelectorAll('.dialog-error').forEach(element => element.remove());
  $('folder-dialog').showModal(); $('folder-name').focus(); $('folder-name').select();
}
$('add-folder').onclick = () => openFolderDialog();
$('cancel-folder').onclick = () => $('folder-dialog').close();
$('create-folder').onclick = async () => {
  const name = $('folder-name').value.trim(), oldName = renamingFolder;
  if (!name) return;
  try {
    if (oldName === null) await command('folder', name);
    else {
      await command('rename-folder', { oldName, newName: name });
      if (folder === oldName) folder = name;
      render(state);
    }
    $('folder-dialog').close();
  } catch {}
};
$('folder-name').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); $('create-folder').click(); } });
$('folder-dialog').addEventListener('close', () => { renamingFolder = null; });
$('settings-button').onclick = () => { $('python-path').value = state.settings.pythonPath; $('settings').showModal(); refreshAudioDevices(); };
$('close-settings').onclick = () => $('settings').close();
$('settings').addEventListener('click', event => {
  if (event.target !== $('settings')) return;
  const bounds = $('settings').getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
    $('settings').close();
  }
});
$('choose-directory').onclick = () => command('choose-directory').catch(() => {});
function saveOutputSettings() {
  $('opus-bitrate-setting').hidden = $('output-format').value !== 'opus';
  $('opus-bitrate').disabled = $('opus-bitrate-setting').hidden;
  command('output-settings', { outputFormat: $('output-format').value, opusBitrate: Number($('opus-bitrate').value) }).catch(() => render(state));
}
$('output-format').onchange = saveOutputSettings;
$('opus-bitrate').onchange = saveOutputSettings;
$('refresh-models').onclick = () => command('refresh-models').catch(() => {});
for (const id of ['transcription-device', 'recording-device', 'detail-device']) {
  $(id).onchange = () => command('device', $(id).checked ? 'cuda' : 'cpu').catch(() => render(state));
}
$('audio-device').onchange = () => command('audio-device', $('audio-device').value).catch(() => renderAudioDevices());
$('refresh-audio-devices').onclick = () => refreshAudioDevices(true);
navigator.mediaDevices.addEventListener('devicechange', () => { if ($('settings').open) refreshAudioDevices(); });
$('save-python').onclick = () => command('python', $('python-path').value).catch(() => {});
setInterval(() => {
  $('timer').textContent = state?.recording ? duration(((paused ? pauseStarted : Date.now()) - startedAt - pausedTime) / 1000) : '00:00:00';
  $('live-timer').textContent = state?.recording === liveId ? $('timer').textContent : duration(state?.library.clips.find(c => c.id === liveId)?.duration);
}, 250);
setControlIcon('live-pause', 'pause', 'Pause recording');
setControlIcon('live-stop', 'stop', 'Stop recording');
setControlIcon('live-expand', 'up', 'Expand transcript');
setControlIcon('play-pause', 'play', 'Play recording');
api.onState(render);
command('state').then(render).catch(() => {});

api.onClose(async () => {
  if (busy) return;
  busy = true;
  await releaseCapture(); flushPCM(); await pcmQueue;
  await command('stop'); await api.invoke('close');
});
