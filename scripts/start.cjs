const { spawn } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');
const args = process.argv.slice(2);
if (process.platform === 'linux' && !args.some(arg => arg === '--ozone-platform' || arg.startsWith('--ozone-platform='))) {
  args.unshift('--ozone-platform=x11');
}
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [...args, path.join(__dirname, '..')], { stdio: 'inherit', env });
child.on('error', error => { console.error(`Unable to launch Electron: ${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
