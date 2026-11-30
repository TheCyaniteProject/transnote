const fs = require('node:fs');
const path = require('node:path');
function wavHeader(bytes, rate) {
  const b = Buffer.alloc(44);
  b.write('RIFF'); b.writeUInt32LE(Math.min(bytes + 36, 0xffffffff), 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(Math.min(bytes, 0xffffffff), 40); return b;
}
function atomicJSON(file, data) { fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2)); fs.renameSync(file + '.tmp', file); }
function loadLibrary(root) {
  fs.mkdirSync(path.join(root, 'audio'), { recursive: true });
  const file = path.join(root, 'library.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { folders: [], clips: [] };
}
module.exports = { wavHeader, atomicJSON, loadLibrary };
