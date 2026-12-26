'use strict';
// RM-49.7: the distributable repository holds no organization's own material. Fails if any file
// contains one of the listed terms (names, places, union names and codes, real people), compared
// without regard to case. The terms are stored encoded so this file doesn't trip the check itself.
// The private deployment repository (it has PRIVATE-DEPLOYMENT.md) is skipped: that's where such
// material belongs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
const root = path.join(__dirname, '..');
const TERMS = Buffer.from('QmVybmFsaWxsbwpCZXJuQ28KQkNFQwp0aHVuZGVyLWRvbWUKQkNEU0EKQkNDREEKQmx1ZSBDb2xsYXIgRm9yZW1hbgpJQUZGIEZpcmUgUmVzY3VlCkNvdXJ0IERlcHV0aWVzIEFzc29jaWF0aW9uCkRlcHV0eSBTaGVyaWZmClR5bGVyIExlYWYKQm9zcXVlIEdyZWVu', 'base64').toString('utf8').split('\n');
const CODES = Buffer.from('MzkwOAoyMjYwCjI0OTkKMTUzNg==', 'base64').toString('utf8').split('\n'); // matched as whole words
// The owner's name belongs in the license and package.json
const OWNER_OK = new Set(['LICENSE', 'LICENSING.md', 'package.json']);

function files() {
  try { return cp.execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean); }
  catch (e) { // not a git checkout: walk the folder
    const out = [], walk = d => { for (const n of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { if (['node_modules', '.git'].includes(n.name)) continue; const p = path.join(d, n.name); n.isDirectory() ? walk(p) : out.push(p); } };
    walk(''); return out;
  }
}

test('no organization’s own material in the distributable repository', { skip: fs.existsSync(path.join(root, 'PRIVATE-DEPLOYMENT.md')) && 'this is the private deployment repository' }, () => {
  const hits = [];
  for (const f of files()) {
    const full = path.join(root, f); let s;
    try { const b = fs.readFileSync(full); if (b.includes(0)) continue; s = b.toString('utf8'); } catch (e) { continue; }
    const low = s.toLowerCase();
    for (const t of TERMS) {
      if (t === TERMS[TERMS.length - 2] && OWNER_OK.has(f)) continue;
      if (low.includes(t.toLowerCase())) hits.push(`${f}: ${t}`);
    }
    if (!/\.(json|txt)$/.test(f) || f === 'package.json') for (const c of CODES) if (new RegExp(`(^|[^0-9A-Za-z#.-])${c}([^0-9A-Za-z]|$)`).test(s)) hits.push(`${f}: ${c}`);
  }
  assert.deepEqual(hits, [], 'Move these to the private deployment repository, or use made-up examples.');
});
