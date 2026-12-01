const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {readCatalog} = require('../electron/model-catalog.cjs');
test('editable catalog validates model folders, repositories, and duplicates', () => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transnote-catalog-'));
 const save = models => fs.writeFileSync(path.join(root, 'model-catalog.json'), JSON.stringify({models}));
 try {
  save([{id:'custom-model',repository:'owner/custom-export'}]);
  assert.equal(readCatalog(root)[0].revision, 'main');
  save([{id:'../outside',repository:'owner/model'}]); assert.throws(()=>readCatalog(root), /folder names/);
  save([{id:'test',repository:'https://example.com/model'}]); assert.throws(()=>readCatalog(root), /repository/);
  save([{id:'test',repository:'owner/model'},{id:'test',repository:'owner/other'}]); assert.throws(()=>readCatalog(root), /unique/);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
