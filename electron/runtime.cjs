const fs = require('node:fs');
const path = require('node:path');
const REQUIRED_MODEL_FILES = ['config.json', 'model.bin', 'tokenizer.json'];
function listModels(root) {
  if (!fs.existsSync(root)) return [];
  const realRoot = fs.realpathSync(root) + path.sep;
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => {
    if (entry.name.startsWith('.') || !entry.isDirectory()) return false;
    try {
      const folder = path.join(root, entry.name);
      return REQUIRED_MODEL_FILES.every(name => {
        const file = path.join(folder, name);
        return fs.statSync(file).isFile() && fs.realpathSync(file).startsWith(realRoot);
      });
    } catch { return false; }
  }).map(entry => entry.name).sort((a, b) => a.localeCompare(b));
}
function modelSizes(root) {
  return Object.fromEntries(listModels(root).map(name => {
    const folder = path.join(root, name);
    let bytes = 0;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile()) bytes += fs.statSync(path.join(folder, entry.name)).size;
    }
    return [name, bytes];
  }));
}
function pythonEnvironment(runtime, executable) {
  const roots = new Set([path.join(runtime.projectRoot, '.venv')]);
  if (path.isAbsolute(executable)) {
    const root = path.dirname(path.dirname(executable));
    if (fs.existsSync(path.join(root, 'pyvenv.cfg'))) roots.add(root);
  }
  const directories = new Set();
  for (const root of roots) {
    const sites = [path.join(root, 'Lib', 'site-packages')];
    const lib = path.join(root, 'lib');
    if (fs.existsSync(lib)) {
      for (const version of fs.readdirSync(lib)) if (version.startsWith('python')) sites.push(path.join(lib, version, 'site-packages'));
    }
    for (const site of sites) {
      const nvidia = path.join(site, 'nvidia');
      if (!fs.existsSync(nvidia)) continue;
      for (const component of fs.readdirSync(nvidia)) {
        for (const subdirectory of ['lib', 'bin']) {
          const folder = path.join(nvidia, component, subdirectory);
          if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) directories.add(folder);
        }
      }
    }
  }
  const env = { ...runtime.env };
  if (directories.size) {
    const libraryPath = process.platform === 'win32' ? 'PATH' : 'LD_LIBRARY_PATH';
    env[libraryPath] = [...directories, ...(env[libraryPath] ? [env[libraryPath]] : [])].join(path.delimiter);
  }
  return env;
}
function initializeRuntime(projectRoot, app) {
  const data = path.join(projectRoot, '.data');
  const models = path.join(projectRoot, 'models');
  const paths = { userData: path.join(data, 'userData'), sessionData: path.join(data, 'session'), temp: path.join(data, 'tmp'), logs: path.join(data, 'logs'), crashDumps: path.join(data, 'crashes') };
  const legacyUserData = app.getPath('userData');
  for (const [name, folder] of Object.entries(paths)) {
    fs.mkdirSync(folder, { recursive: true }); app.setPath(name, folder);
  }
  fs.mkdirSync(models, { recursive: true });
  const config = path.join(paths.userData, 'settings.json');
  const legacyConfigs = [path.join(legacyUserData, 'settings.json'), path.join(app.getPath('appData'), app.getName(), 'settings.json')];
  for (const legacyConfig of legacyConfigs) {
    if (!fs.existsSync(config) && legacyConfig !== config && fs.existsSync(legacyConfig)) fs.copyFileSync(legacyConfig, config);
  }
  const env = { ...process.env,
    TMPDIR: paths.temp, TMP: paths.temp, TEMP: paths.temp,
    HF_HOME: path.join(models, '.cache'), HF_HUB_CACHE: path.join(models, '.cache', 'hub'),
    HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    XDG_CACHE_HOME: path.join(data, 'cache'), PYTHONPYCACHEPREFIX: path.join(data, 'pycache'),
    PIP_CACHE_DIR: path.join(data, 'pip-cache'), CUDA_CACHE_PATH: path.join(data, 'cuda-cache')
  };
  return { projectRoot, data, models, temp: paths.temp, env };
}
module.exports = { initializeRuntime, listModels, modelSizes, pythonEnvironment };
