'use strict';
// RM-46 removing departments: delete (no records), move documents, retire and bring back.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-depts-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), B = client();
let ecc, tst, old, bid;

test('delete a department with no records; refuse one with records', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  tst = (await A('POST', '/api/admin/depts', { code: 'TST', name: 'Test' })).body.id;
  old = (await A('POST', '/api/admin/depts', { code: 'OLD', name: 'Old 911' })).body.id;
  bid = (await A('POST', '/api/admin/users', { username: 'bo', first_name: 'Bo', last_name: 'Brown', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${tst}/members/${bid}`, { role: 'editor' });
  await A('POST', '/api/docs', { dept_id: tst, title: 'Scratch', type: 'other' });
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  assert.equal((await B('GET', `/api/admin/depts/${tst}/removal`)).status, 403);
  const s = (await A('GET', `/api/admin/depts/${tst}/removal`)).body;
  assert.equal(s.can_delete, true); assert.equal(s.docs, 1); assert.equal(s.members, 1);
  assert.equal((await A('DELETE', `/api/admin/depts/${tst}`, { confirm: 'XYZ' })).status, 400);
  assert.equal((await A('DELETE', `/api/admin/depts/${tst}`, { confirm: 'tst' })).status, 200);
  assert.equal(await db('departments').where({ id: tst }).first(), undefined);
  assert.equal((await db('docs').where({ dept_id: tst }).count({ n: '*' }))[0].n, 0);
  assert.ok(await db('users').where({ id: bid }).first(), 'accounts stay');
  const pub = (await A('POST', '/api/docs', { dept_id: old, title: 'Radio', type: 'sop' })).body.id;
  await A('POST', `/api/docs/${pub}/publish`, { approve_rest: true });
  assert.equal((await A('GET', `/api/admin/depts/${old}/removal`)).body.can_delete, false);
  assert.equal((await A('DELETE', `/api/admin/depts/${old}`, { confirm: 'OLD' })).status, 409);
});

test('move documents keeping their history; retire archives the rest and removes roles; bring back', async () => {
  const keep = (await A('POST', '/api/docs', { dept_id: old, title: 'Paging', type: 'sop' })).body.id;
  await A('POST', `/api/docs/${keep}/publish`, { approve_rest: true });
  const radio = (await A('GET', `/api/admin/depts/${old}/removal`)).body.list.find(x => x.title === 'Radio').id;
  assert.equal((await A('POST', `/api/admin/depts/${old}/move`, { doc_ids: [radio], to: ecc, reason: 'Merged' })).body.moved, 1);
  const d = (await A('GET', `/api/docs/${radio}`)).body;
  assert.equal(d.doc.dept_code, 'ECC'); assert.equal(d.doc.published_version, 1, 'versions came along');
  assert.match((await A('GET', `/api/docs/${radio}/events`)).body[0].text, /from OLD to ECC: Merged/);
  await A('PUT', `/api/admin/depts/${old}/members/${bid}`, { role: 'viewer' });
  assert.equal((await A('POST', `/api/admin/depts/${old}/retire`, { reason: 'Merged into ECC', confirm: 'nope' })).status, 400);
  const r = await A('POST', `/api/admin/depts/${old}/retire`, { reason: 'Merged into ECC', confirm: 'OLD' });
  assert.equal(r.status, 200); assert.equal(r.body.archived, 1);
  assert.match((await A('GET', `/api/docs/${keep}`)).body.records.archived.reason, /OLD retired: Merged into ECC/);
  assert.equal((await db('member_roles').where({ dept_id: old }).count({ n: '*' }))[0].n, 0);
  assert.ok(!(await A('GET', '/api/me')).body.depts.some(x => x.id === old), 'gone from pickers');
  assert.ok((await A('GET', '/api/admin/dept-unions')).body.find(x => x.id === old).retired);
  assert.equal((await A('POST', `/api/admin/depts/${old}/move`, { all: true, to: old })).status, 400);
  assert.equal((await A('POST', `/api/admin/depts/${old}/unretire`, { reason: 'Reorg undone' })).status, 200);
  assert.ok((await A('GET', '/api/me')).body.depts.some(x => x.id === old));
  const acts = (await db('audit').select('action')).map(a => a.action);
  for (const a of ['dept.delete', 'doc.move', 'dept.move_docs', 'dept.retire', 'dept.unretire']) assert.ok(acts.includes(a), a);
});
