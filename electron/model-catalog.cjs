const fs = require('node:fs');
const path = require('node:path');
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) && value.length <= 100;
function readCatalog(projectRoot) {
  const file = path.join(projectRoot, 'model-catalog.json');
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(catalog.models)) throw new Error('model-catalog.json must contain a models array.');
  const ids = new Set();
  return catalog.models.map(model => {
    if (!validId(model.id) || ids.has(model.id)) throw new Error('Model catalog IDs must be unique folder names.');
    if (typeof model.repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(model.repository)) throw new Error(`Invalid Hugging Face repository for ${model.id}.`);
    if (model.revision !== undefined && (typeof model.revision !== 'string' || !model.revision || model.revision.length > 200)) throw new Error(`Invalid revision for ${model.id}.`);
    ids.add(model.id);
    return { id: model.id, repository: model.repository, revision: model.revision || 'main', sizeMB: Number.isFinite(model.sizeMB) && model.sizeMB > 0 ? model.sizeMB : null, description: typeof model.description === 'string' ? model.description : '' };
  });
}
module.exports = {readCatalog, validId};
