import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-limits-'));
const original = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const paths = Object.fromEntries(Object.keys(original.paths).map(key => [key,
  key === 'root' ? fixture : key === 'memoryDatabases' ? [path.join(fixture, 'memory.sqlite3')] : path.join(fixture, 'paths', key)]));
const configFile = path.join(fixture, 'config.json');
fs.writeFileSync(configFile, JSON.stringify({ ...original, paths }));
process.env.SHARED_BRAIN_CONFIG = configFile;
const { saveHandoff } = await import('../src/handoff.mjs');
const ledger = path.join(fixture, 'data/handoffs.jsonl');
const valid = { project: 'test/handoff-limits', summary: 's'.repeat(4000), notes: 'n'.repeat(4000),
  decisions: Array.from({length:30}, (_,i)=>`decision ${i}`),
  remaining: Array.from({length:30}, (_,i)=>`next ${i}`),
  filesModified: Array.from({length:30}, (_,i)=>`file ${i}`) };
const saved = saveHandoff(valid);
const persisted = JSON.parse(fs.readFileSync(ledger,'utf8').trim());
assert.equal(saved.ok,true);
for (const field of Object.keys(valid)) assert.deepEqual(persisted[field],valid[field]);
const before = fs.readFileSync(ledger,'utf8');
let rejected = 0;
for (const field of ['summary','notes','decisions','remaining','filesModified']) {
  const value = typeof valid[field] === 'string' ? valid[field]+'x' : [...valid[field],'extra'];
  assert.throws(()=>saveHandoff({...valid,[field]:value}), error => {
    assert.match(error.message,new RegExp(field));
    assert.match(error.message,/nothing was saved/);
    return true;
  });
  assert.equal(fs.readFileSync(ledger,'utf8'),before,`${field} must not append a partial record`);
  rejected++;
}
assert.throws(()=>saveHandoff({project:'x',summary:'ok',files:Array(31).fill('file')}),/filesModified/);
assert.equal(fs.readFileSync(ledger,'utf8'),before);
console.log(`Handoff limits: exact boundary round-trip; ${rejected+1} oversized payloads rejected without a write.`);
