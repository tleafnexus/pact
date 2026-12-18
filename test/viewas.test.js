'use strict';
// RM-28 view as.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-viewas-'));
const { app, migrate } = require('../server/index.js');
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
async function person(username, name, roles) {
  const id = (await A('POST', '/api/admin/users', { username, name, password: 'password123' })).body.id;
  const c = client();
  await c('POST', '/api/login', { username, password: 'password123' });
  await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  for (const [dept, role] of roles) await A('PUT', `/api/admin/depts/${dept}/members/${id}`, { role });
  return (U[username] = { id, c });
}
const content = t => ({ meta: {}, refs: [], secs: [{ id: 's1', title: t, subs: [{ id: 'u1', title: 'One', by: '', date: '2020-01-01', blocks: [{ id: 'b1', type: 'p', text: t, items: [] }] }] }] });
let trn, ops, trnDoc, opsDoc;

test('setup: two departments, each with a department-only document', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'TRN', deptName: 'Training', sample: { title: 'Training Guide', content: content('Train') } });
  trn = (await A('GET', '/api/me')).body.depts[0].id;
  ops = (await A('POST', '/api/admin/depts', { code: 'OPS', name: 'Operations' })).body.id;
  trnDoc = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${trnDoc}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${trnDoc}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  opsDoc = (await A('POST', '/api/docs', { dept_id: ops, title: 'Ops Manual', type: 'sop', content: content('Ops') })).body.id;
  assert.ok(opsDoc);
  await A('PUT', `/api/docs/${opsDoc}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${opsDoc}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  await person('pat', 'Pat Lee', [[trn, 'viewer'], [ops, 'editor']]);
  await person('olga', 'Olga Ops Admin', [[ops, 'admin']]);
  await person('dora', 'Dora Training', [[trn, 'viewer']]);
});

test('a site admin views as someone: sees what they see, and nothing can be changed', async () => {
  assert.equal((await A('POST', '/api/view-as', { user_id: U.pat.id, reason: '' })).status, 400);
  assert.equal((await A('POST', '/api/view-as', { user_id: (await A('GET', '/api/me')).body.user.id, reason: 'Testing' })).status, 400);
  const before = await db('users').where({ id: U.pat.id }).first();
  assert.equal((await A('POST', '/api/view-as', { user_id: U.pat.id, reason: 'Can’t see 3.16' })).status, 200);
  const me = (await A('GET', '/api/me')).body;
  assert.equal(me.user.name, 'Pat Lee'); assert.equal(me.user.is_admin, false);
  assert.equal(me.view_as.name, 'Pat Lee'); assert.equal(me.view_as.by, 'Ada Admin'); assert.equal(me.view_as.reason, 'Can’t see 3.16'); assert.equal(me.view_as.scoped, false);
  assert.deepEqual((await A('GET', '/api/docs')).body.map(d => d.title).sort(), ['Ops Manual', 'Training Guide']);
  // read-only, whatever the change
  const d = (await A('GET', `/api/docs/${opsDoc}`)).body;
  const w = await A('PUT', `/api/docs/${opsDoc}/draft`, { content: d.content, rev: d.rev });
  assert.equal(w.status, 403); assert.match(w.body.error, /Read-only/);
  assert.equal((await A('POST', '/api/notifications/read', { all: true })).status, 403);
  assert.equal((await A('PUT', '/api/me/prefs', { theme: 'dark' })).status, 403);
  assert.equal((await A('POST', `/api/docs/${opsDoc}/suggestions`, { sub: 'u1', text: 'x' })).status, 403);
  // not their visit
  await A('GET', '/api/dashboard');
  const after = await db('users').where({ id: U.pat.id }).first();
  assert.equal(after.visit_at, before.visit_at);
  // exit: the admin's own session carries on
  assert.equal((await A('POST', '/api/view-as/exit', {})).status, 200);
  const back = (await A('GET', '/api/me')).body;
  assert.equal(back.user.name, 'Ada Admin'); assert.equal(back.view_as, null);
});

test('a department admin views only people in their departments, and only through those departments', async () => {
  const O = U.olga.c;
  assert.equal((await O('POST', '/api/view-as', { user_id: (await A('GET', '/api/me')).body.user.id, reason: 'Testing' })).status, 403); // a site admin
  assert.equal((await O('POST', '/api/view-as', { user_id: U.dora.id, reason: 'Testing' })).status, 403); // not in OPS
  assert.equal((await U.dora.c('POST', '/api/view-as', { user_id: U.pat.id, reason: 'Testing' })).status, 403); // no People and access
  assert.equal((await O('POST', '/api/view-as', { user_id: U.pat.id, reason: 'Where’s my review?' })).status, 200);
  const me = (await O('GET', '/api/me')).body;
  assert.equal(me.view_as.scoped, true); assert.equal(me.view_as.outside, 1);
  assert.equal(me.depts.find(d => d.id === trn).member, false);
  assert.deepEqual((await O('GET', '/api/docs')).body.map(d => d.title), ['Ops Manual']);
  assert.ok([403, 404].includes((await O('GET', `/api/docs/${trnDoc}`)).status));
  const acc = (await O('GET', '/api/me/access')).body;
  assert.deepEqual(acc.depts.map(d => d.dept), ['OPS']);
  await O('POST', '/api/view-as/exit', {});
  // olga herself is unchanged
  assert.equal((await O('GET', '/api/me')).body.user.name, 'Olga Ops Admin');
});

test('it ends after 30 minutes, and the person can see every time', async () => {
  assert.equal((await A('POST', '/api/view-as', { user_id: U.dora.id, reason: 'Checking access' })).status, 200);
  assert.equal((await A('GET', '/api/me')).body.user.name, 'Dora Training');
  await db('view_as').whereNull('ended_at').update({ expires_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await A('GET', '/api/me')).body.user.name, 'Ada Admin');
  const ends = await db('audit').where({ action: 'viewas.end' }).select('detail');
  assert.ok(ends.some(e => /timed out/.test(e.detail)));
  const starts = await db('audit').where({ action: 'viewas.start' });
  assert.equal(starts.length, 3);
  const pat = (await U.pat.c('GET', '/api/me/access')).body.viewed_as;
  assert.deepEqual(pat.map(v => v.by).sort(), ['Ada Admin', 'Olga Ops Admin']);
  assert.ok(pat.some(v => v.reason === 'Can’t see 3.16'));
  // signing out ends it too
  await A('POST', '/api/view-as', { user_id: U.pat.id, reason: 'Again' });
  await A('POST', '/api/logout', {});
  assert.equal((await db('view_as').whereNull('ended_at')).length, 0);
});
