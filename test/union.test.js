'use strict';
// RM-05 union shop.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-union-'));
const { app, migrate, peopleTick } = require('../server/index.js');
const { db } = require('../server/db.js');
const N = require('../server/notify.js');
let server, base;
before(async () => { await migrate(); await require('./fixtures').seed(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; N.setTestTransport({ sendMail: async () => ({}) }); });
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
const content = t => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: 'Chief', date: '2020-01-01', blocks: [{ id: 'b1', type: 'p', text: t, items: [] }] }] }] });
let ecc, docId, unions;
async function edit(text) {
  const d = (await A('GET', `/api/docs/${docId}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = text;
  assert.equal((await A('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev })).status, 200);
}
const pub = labor => A('POST', `/api/docs/${docId}/publish`, { ignore_open_reviews: true, approve_rest: true, labor });
const notes = async u => (await U[u].c('GET', '/api/notifications')).body.items;
const id = n => unions.find(u => u.name === n).id;

test('the site-wide list of unions', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', sample: { title: 'Radio Procedures', content: content('Use channel 1.') } });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  unions = (await A('GET', '/api/unions')).body;
  assert.equal(unions.length, 4);
  assert.ok(unions.some(u => u.name === 'DOA' && u.code === '303'));
  await person('dana', 'Dana Dept Admin', ecc, 'admin');
  assert.equal((await U.dana.c('POST', '/api/admin/unions', { name: 'Teamsters', code: '492' })).status, 403);
  assert.equal((await A('POST', '/api/admin/unions', { name: 'DOA', code: 'x' })).status, 409);
  assert.equal((await A('POST', '/api/admin/unions', { name: 'Teamsters', code: '492' })).status, 200);
  unions = (await A('GET', '/api/unions')).body;
  // baseline publish never asks
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
});

test('off by default; a department admin turns it on and picks its unions', async () => {
  await edit('Use channel 2.');
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.union, null);
  assert.equal((await pub()).status, 200, 'no question when the department isn’t a union shop');
  assert.equal((await U.dana.c('PUT', `/api/depts/${ecc}/union`, { on: true, union_ids: [] })).status, 400);
  assert.equal((await U.dana.c('PUT', `/api/depts/${ecc}/union`, { on: true, union_ids: [id('DOA'), id('Office Staff')], remind: 'no placeholder' })).status, 400);
  assert.equal((await U.dana.c('PUT', `/api/depts/${ecc}/union`, { on: true, union_ids: [id('DOA'), id('Office Staff')] })).status, 200);
  const u = (await A('GET', `/api/docs/${docId}`)).body.union;
  assert.equal(u.on, true); assert.match(u.remind, /meet and confer with the union\(s\) before they take effect: DOA \(303\); Office Staff \(202\)\./);
});

test('publishing asks the question, and the answer is kept with the version', async () => {
  await edit('Use channel 3.');
  const before = (await db('doc_versions').where({ doc_id: docId })).length;
  assert.equal((await pub()).status, 400);
  assert.equal((await pub({ kind: 'met', union_ids: [id('DOA')], dates: ['2026-12-01'] })).status, 400, 'needs I confirm');
  assert.equal((await pub({ kind: 'met', union_ids: [id('Teamsters')], dates: ['2026-12-01'], confirm: true })).status, 400, 'only the department’s unions');
  assert.equal((await pub({ kind: 'met', union_ids: [id('DOA')], dates: [], confirm: true })).status, 400, 'needs a date');
  assert.equal((await pub({ kind: 'not_yet', confirm: true })).status, 400, 'needs a reason');
  assert.equal((await db('doc_versions').where({ doc_id: docId })).length, before, 'nothing published');
  const ok = await pub({ kind: 'met', union_ids: [id('DOA')], dates: ['2026-12-01', '2026-12-08'], notes: 'Agreed at labor-management meeting', confirm: true });
  assert.equal(ok.status, 200);
  const L = (await A('GET', `/api/docs/${docId}/labor`)).body;
  assert.equal(L.records.length, 1);
  const r = L.records[0];
  assert.equal(r.answer, 'Yes, we met and conferred'); assert.deepEqual(r.unions, ['DOA (303)']); assert.deepEqual(r.dates, ['2026-12-01', '2026-12-08']);
  assert.equal(r.by, 'Ada Admin'); assert.equal(r.label, 'Edition 1, Change 2');
  // a correction is a note beside it, never in place of it; approvers only
  await person('val', 'Val Viewer', ecc, 'viewer');
  assert.equal((await U.val.c('POST', `/api/labor/${r.id}/notes`, { text: 'Wrong date' })).status, 403);
  assert.equal((await A('POST', `/api/labor/${r.id}/notes`, { text: 'Second meeting was 12/9, not 12/8.' })).status, 200);
  const r2 = (await A('GET', `/api/docs/${docId}/labor`)).body.records[0];
  assert.deepEqual(r2.dates, ['2026-12-01', '2026-12-08']); assert.equal(r2.corrections[0].text, 'Second meeting was 12/9, not 12/8.');
  // renaming the union later doesn't rewrite the record
  assert.equal((await A('PUT', `/api/admin/unions/${id('DOA')}`, { name: 'Detention Officers Association' })).status, 200);
  assert.deepEqual((await A('GET', `/api/docs/${docId}/labor`)).body.records[0].unions, ['DOA (303)']);
});

test('memos: adopting asks too', async () => {
  assert.equal((await A('PUT', `/api/docs/${docId}/memos/m1`, { data: { no: 'Memo 1', title: 'Temp', targets: ['b1'], date: '2026-12-10' } })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${docId}/memos/m1`, { action: 'adopt' })).status, 400);
  assert.equal((await A('PUT', `/api/docs/${docId}/memos/m1`, { action: 'adopt', labor: { kind: 'not_needed', reason: 'Radio channel numbers only.', confirm: true } })).status, 200);
  const L = (await A('GET', `/api/docs/${docId}/labor`)).body.records;
  assert.equal(L[0].memo_no, 'Memo 1'); assert.equal(L[0].reason, 'Radio channel numbers only.');
});

test('union representatives see the records, with a CSV, and can be told', async () => {
  await person('rae', 'Rae Rep', null, null);
  await person('rob', 'Rob Reader', null, null);
  for (const [u, un] of [['rae', id('Office Staff')], ['rob', null]]) {
    await U[u].c('POST', '/api/requests', { dept_id: ecc, reason: 'Need to read' });
    const rq = (await db('access_requests').where({ user_id: U[u].id }).first()).id;
    assert.equal((await A('POST', `/api/requests/${rq}/decide`, { approve: true, union_id: un })).status, 200);
  }
  assert.equal((await U.rob.c('GET', `/api/docs/${docId}/labor`)).status, 403);
  assert.equal((await U.rob.c('GET', `/api/docs/${docId}`)).body.can.labor, false);
  assert.equal((await U.rae.c('GET', `/api/docs/${docId}`)).body.can.labor, true);
  assert.equal((await U.rae.c('GET', `/api/docs/${docId}/labor`)).body.records.length, 2);
  const csv = await fetch(base + `/api/docs/${docId}/labor.csv`, { headers: { 'X-PACT': '1' } });
  assert.equal(csv.status, 401);
  // notify representatives on publish, when the department turns it on
  const s = (await U.dana.c('GET', `/api/depts/${ecc}/union`)).body;
  assert.ok(s.holders.some(h => h.name === 'Rae Rep' && h.union_id === id('Office Staff')));
  await U.dana.c('PUT', `/api/depts/${ecc}/union`, { on: true, union_ids: [id('DOA'), id('Office Staff')], notify: true });
  await edit('Use channel 4.');
  assert.equal((await pub({ kind: 'not_yet', reason: 'FCC deadline', confirm: true })).status, 200);
  assert.ok((await notes('rae')).some(n => /was published\. Its labor relations record: Not yet/.test(n.title)));
  assert.equal((await notes('rob')).filter(n => /labor relations/.test(n.title)).length, 0);
  assert.equal((await db('audit').where({ action: 'labor.answer' })).length, 3);
});

test('site admins assign unions from either side, and rename departments', async () => {
  const fin = (await A('POST', '/api/admin/depts', { code: 'FIN', name: 'Finance' })).body.id;
  assert.equal((await U.dana.c('GET', '/api/admin/dept-unions')).status, 403);
  assert.equal((await U.dana.c('PUT', `/api/admin/unions/${id('Youth Services')}/depts`, { dept_ids: [fin] })).status, 403);
  assert.equal((await A('PUT', `/api/admin/unions/${id('Youth Services')}/depts`, { dept_ids: [fin, ecc] })).status, 200);
  let du = (await A('GET', '/api/admin/dept-unions')).body;
  assert.ok(du.find(d => d.id === fin).union_ids.includes(id('Youth Services'))); assert.equal(du.find(d => d.id === fin).on, false, 'assigning doesn’t turn the reminders on');
  assert.ok(du.find(d => d.id === ecc).union_ids.includes(id('Youth Services')));
  // from the department's side, without touching its reworded reminder
  await U.dana.c('PUT', `/api/depts/${ecc}/union`, { remind: 'Meet and confer first with {unions}.' });
  assert.equal((await A('PUT', `/api/depts/${ecc}/union`, { union_ids: [id('DOA')] })).status, 200);
  const s = (await U.dana.c('GET', `/api/depts/${ecc}/union`)).body;
  assert.deepEqual(s.union_ids, [id('DOA')]); assert.equal(s.remind, 'Meet and confer first with {unions}.'); assert.equal(s.on, true);
  // removing a department's last union turns its reminders off
  await A('PUT', `/api/admin/unions/${id('DOA')}/depts`, { dept_ids: [] });
  du = (await A('GET', '/api/admin/dept-unions')).body;
  assert.equal(du.find(d => d.id === ecc).on, false);
  // renaming
  assert.equal((await U.dana.c('PUT', `/api/admin/depts/${fin}`, { name: 'Finance Dept' })).status, 403);
  assert.equal((await A('PUT', `/api/admin/depts/${fin}`, { code: 'ecc' })).status, 409);
  assert.equal((await A('PUT', `/api/admin/depts/${fin}`, { code: 'fin', name: 'Finance and Budget' })).status, 200);
  assert.equal((await db('departments').where({ id: fin }).first()).name, 'Finance and Budget');
});
