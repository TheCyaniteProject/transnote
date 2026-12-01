const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {initializeRuntime, listModels, modelSizes, pythonEnvironment} = require('../electron/runtime.cjs');
test('runtime stores app data locally and copies existing settings once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-runtime-'));
  try {
    const legacy = path.join(root, 'legacy'); fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({mode:'disabled'}));
    const paths = new Map();
    const app = {getPath: name => paths.get(name) || legacy, setPath: (name, value) => paths.set(name,value), getName: () => 'transnote'};
    const project = path.join(root, 'project');
    const runtime = initializeRuntime(project, app);
    for (const folder of paths.values()) assert.ok(folder.startsWith(project + path.sep));
    assert.equal(runtime.env.HF_HUB_OFFLINE, '1');
    assert.ok(runtime.env.HF_HOME.startsWith(runtime.models));
    assert.equal(JSON.parse(fs.readFileSync(path.join(paths.get('userData'), 'settings.json'))).mode, 'disabled');
    const folder = path.join(runtime.models, 'distil-large-v3'); fs.mkdirSync(folder);
    for (const file of ['model.bin', 'config.json']) fs.writeFileSync(path.join(folder,file),'{}');
    assert.deepEqual(listModels(runtime.models), []);
    fs.writeFileSync(path.join(folder,'tokenizer.json'),'{}');
    assert.deepEqual(listModels(runtime.models), ['distil-large-v3']);
    assert.equal(modelSizes(runtime.models)['distil-large-v3'], 6);
  } finally {fs.rmSync(root, {recursive:true, force:true});}
});

test('Python workers discover project-local NVIDIA libraries before process startup', () => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(),'transnote-cuda-'));
 try {
  const cublas = path.join(root,'.venv/lib/python3.10/site-packages/nvidia/cublas/lib');
  const cudnn = path.join(root,'.venv/lib/python3.10/site-packages/nvidia/cudnn/lib');
  fs.mkdirSync(cublas,{recursive:true});fs.mkdirSync(cudnn,{recursive:true});
  const key = process.platform === 'win32' ? 'PATH' : 'LD_LIBRARY_PATH';
  const env = pythonEnvironment({projectRoot:root,env:{[key]:'/existing/libraries'}},path.join(root,'.venv/bin/python'));
  const entries=env[key].split(path.delimiter);
  assert.ok(entries.includes(cublas));assert.ok(entries.includes(cudnn));
  assert.equal(entries.at(-1),'/existing/libraries');
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
