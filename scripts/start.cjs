const { spawn } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');
const fs = require('node:fs');
const root = path.resolve(__dirname, '..');
const data = path.join(root, '.data');
for (const directory of ['userData', 'cache', 'tmp']) fs.mkdirSync(path.join(data, directory), { recursive: true });
const args = process.argv.slice(2);
if (process.platform === 'linux' && !args.some(arg => arg === '--ozone-platform' || arg.startsWith('--ozone-platform='))) {
  args.unshift('--ozone-platform=x11');
}
args.unshift('--user-data-dir=' + path.join(data, 'userData'), '--disk-cache-dir=' + path.join(data, 'cache'));
const env = { ...process.env, TMPDIR: path.join(data, 'tmp'), TMP: path.join(data, 'tmp'), TEMP: path.join(data, 'tmp'), XDG_CACHE_HOME: path.join(data, 'cache'), NODE_COMPILE_CACHE: path.join(data, 'node-cache') };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [...args, path.join(__dirname, '..')], { stdio: 'inherit', env });
child.on('error', error => { console.error(`Unable to launch Electron: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
