const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
function wavHeader(bytes, rate) {
  const b = Buffer.alloc(44);
  b.write('RIFF'); b.writeUInt32LE(Math.min(bytes + 36, 0xffffffff), 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(Math.min(bytes, 0xffffffff), 40); return b;
}
function formatTranscript(segments) {
  let text = '', previousEnd = null;
  for (const segment of [...segments].sort((a, b) => a.start - b.start)) {
    const words = segment.text.trim();
    if (!words) continue;
    if (text) text += previousEnd !== null && segment.start - previousEnd >= 30 ? '\n\n' : ' ';
    text += words;
    previousEnd = Math.max(previousEnd ?? 0, segment.end);
  }
  return text;
}
function audioPath(root, clip) {
  return path.join(root, 'audio', path.basename(clip.audioFile || clip.id + '.wav'));
}
function availableAudioName(root, base = 'recording', alwaysNumber = false) {
  base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 120) || 'audio';
  let n = 1, name = alwaysNumber ? `${base}_${n}` : base;
  while (['.wav', '.opus', '.wav.partial', '.opus.partial'].some(extension => fs.existsSync(path.join(root, 'audio', name + extension)))) name = `${base}_${++n}`;
  return name;
}
function writeTranscript(root, clip) {
  if (typeof clip.transcriptFile !== 'string' || path.basename(clip.transcriptFile) !== clip.transcriptFile || !clip.transcriptFile.endsWith('.txt')) {
    const base = path.parse(clip.audioFile || clip.id + '.wav').name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'transcript';
    let name = base + '.txt', number = 1;
    while (fs.existsSync(path.join(root, name))) name = `${base}_${++number}.txt`;
    clip.transcriptFile = name;
  }
  const file = path.join(root, clip.transcriptFile);
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, clip.transcript ? clip.transcript + '\n' : '', {encoding:'utf8', flag:'wx'});
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  return file;
}
function atomicJSON(file, data) { fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2)); fs.renameSync(file + '.tmp', file); }
function loadLibrary(root) {
  fs.mkdirSync(path.join(root, 'audio'), { recursive: true });
  const file = path.join(root, 'library.json');
  const library = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { folders: [], clips: [] };
  for (const clip of library.clips) if (clip.segments?.length) clip.transcript = formatTranscript(clip.segments);
  return library;
}
module.exports = { writeTranscript, audioPath, availableAudioName, formatTranscript, wavHeader, atomicJSON, loadLibrary };
