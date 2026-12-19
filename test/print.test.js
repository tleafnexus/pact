'use strict';
// RM-22 double-sided printing: the header settings behind it. (The page layout itself runs in the
// browser with Paged.js and is checked there.)
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-print-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base, cookie = '';
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const A = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
};

test('double-sided is the default, and a county default can change it for new documents', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const d = (await A('GET', '/api/header-default')).body;
  assert.equal(d.builtin.duplex, 'double'); assert.equal(d.builtin.blankNote, true);
  assert.equal((await A('PUT', '/api/header-default', { header: { duplex: 'single', blankNote: false } })).status, 200);
  const dept = (await A('GET', '/api/me')).body.depts[0].id;
  const id = (await A('POST', '/api/docs', { dept_id: dept, title: 'Radio', type: 'sop', content: { meta: {}, refs: [], secs: [] } })).body.id;
  const doc = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal(doc.content.meta.duplex, 'single'); assert.equal(doc.content.meta.blankNote, false);
  // a document can turn on right-hand pages for every subsection; the change is in its header history
  assert.equal((await A('PUT', `/api/docs/${id}/header`, { header: { ...doc.content.meta, subRight: true } })).status, 200);
  const h = (await A('GET', `/api/docs/${id}/header-history`)).body;
  assert.ok(JSON.stringify(h).includes('each subsection on a right-hand page'));
});
