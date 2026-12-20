'use strict';
// RM-34 document types and templates.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-types-'));
const { app, migrate, peopleTick } = require('../server/index.js');
const { db } = require('../server/db.js');
const N = require('../server/notify.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; N.setTestTransport({ sendMail: async () => ({}) }); });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
const A = client();
const U = {};
async function person(username, name, dept, role) {
  const id = (await A('POST', '/api/admin/users', { username, name, password: 'password123' })).body.id;
  const c = client();
  await c('POST', '/api/login', { username, password: 'password123' });
  await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  if (dept) await A('PUT', `/api/admin/depts/${dept}/members/${id}`, { role });
  return (U[username] = { id, c });
}
let ecc, fin;

test('built-in county types, with a Policy template', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  fin = (await A('POST', '/api/admin/depts', { code: 'FIN', name: 'Finance' })).body.id;
  const T = (await A('GET', `/api/doc-types?dept=${ecc}`)).body;
  assert.deepEqual(T.map(t => t.key), ['sop', 'policy', 'training', 'reference', 'other']);
  const pol = T.find(t => t.key === 'policy');
  assert.equal(pol.template.policy, true); assert.deepEqual(pol.template.secs.map(s => s.title), ['Purpose', 'Scope', 'Policy', 'Procedure']);
  assert.ok((await A('GET', '/api/me')).body.doc_types.some(t => t.name === 'Training guide'));
});

test('departments add their own; site admins keep the county-wide ones', async () => {
  await person('dana', 'Dana ECC Admin', ecc, 'admin');
  await person('ed', 'Ed Editor', ecc, 'editor');
  const D = U.dana.c;
  assert.equal((await D('POST', '/api/doc-types', { name: 'County Thing' })).status, 403);
  assert.equal((await D('POST', '/api/doc-types', { name: 'Run card', dept_id: fin })).status, 403, 'not their department');
  assert.equal((await U.ed.c('POST', '/api/doc-types', { name: 'Run card', dept_id: ecc })).status, 403, 'editors can’t');
  assert.equal((await D('POST', '/api/doc-types', { name: 'policy', dept_id: ecc })).status, 409, 'clashes with a county type');
  const r = await D('POST', '/api/doc-types', { name: 'Run card', dept_id: ecc, visibility: 'department', template: { secs: [{ title: 'When', subs: [] }, { title: 'Steps', subs: ['Radio', 'CAD'] }] } });
  assert.equal(r.status, 200);
  const rc = (await A('GET', `/api/doc-types?dept=${ecc}`)).body.find(t => t.name === 'Run card');
  assert.equal(rc.dept_id, ecc); assert.equal(rc.visibility, 'department'); assert.deepEqual(rc.template.secs[1].subs, ['Radio', 'CAD']);
  assert.ok(!(await A('GET', `/api/doc-types?dept=${fin}`)).body.some(t => t.name === 'Run card'), 'only that department sees it');
  // documents use the types their department has
  const id = (await U.ed.c('POST', '/api/docs', { dept_id: ecc, title: 'Fire run card', type: rc.key, content: { meta: {}, secs: [], refs: [] } })).body.id;
  const doc = (await U.ed.c('GET', `/api/docs/${id}`)).body.doc;
  assert.equal(doc.type, rc.key); assert.equal(doc.visibility, 'department', 'the type’s default');
  const fd = (await A('POST', '/api/docs', { dept_id: fin, title: 'Budget', type: rc.key, content: { meta: {}, secs: [], refs: [] } })).body.id;
  assert.equal((await A('GET', `/api/docs/${fd}`)).body.doc.type, 'sop', 'another department’s type falls back to SOP');
  // retired: kept on documents, not offered, and SOP can't be retired
  const sop = (await A('GET', '/api/doc-types')).body.find(t => t.key === 'sop');
  assert.equal((await A('PUT', `/api/doc-types/${sop.id}`, { retired: true })).status, 400);
  assert.equal((await D('PUT', `/api/doc-types/${rc.id}`, { retired: true })).status, 200);
  assert.ok(!(await A('GET', `/api/doc-types?dept=${ecc}`)).body.some(t => t.key === rc.key));
  assert.equal((await U.ed.c('GET', `/api/docs/${id}`)).body.doc.type, rc.key);
  assert.equal((await A('PUT', `/api/docs/${id}/settings`, { type: rc.key })).status, 200, 'unchanged type is fine');
  assert.equal((await A('PUT', `/api/docs/${id}/settings`, { type: 'policy' })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${id}/settings`, { type: rc.key })).status, 400, 'can’t move back to a retired type');
});
