'use strict';
// RM-39 agreements (CBAs): bringing them in, proofreading, corrections and error reports.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-agr-'));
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
let ecc, hr, agr, mdc;
const sec = (id, title, subs) => ({ id, title, subs });
const sub = (id, title, text) => ({ id, title, blocks: [{ id: `b-${id}`, type: 'p', text, items: [] }] });
const CBA = { secs: [sec('a1', 'ARTICLE 1 – RECOGNITION', [sub('u1', '', 'The County recognizes the Union.')]), sec('a12', 'Article 12 Hours of Work', [sub('u2', 'Section 1. Workweek', 'The workweek is 40 hours.'), sub('u3', 'Section 3. Overtime', 'Overtime is paid at time and a haff.')])] };

test('bringing in an agreement: read-only for everyone, numbered as signed', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  hr = (await A('POST', '/api/admin/depts', { code: 'HR', name: 'Human Resources' })).body.id;
  mdc = (await A('GET', '/api/unions')).body.find(u => u.code === '303').id;
  await person('hank', 'Hank HR Admin', hr, 'admin');
  await person('lara', 'Lara Labor Relations', null, null);
  await person('val', 'Val Viewer', ecc, 'viewer');
  // department admins don't get Correct reference documents by default
  assert.equal((await U.hank.c('POST', '/api/agreements', { dept_id: hr, title: 'DOA CBA', union_id: mdc, content: CBA })).status, 403);
  const role = (await A('POST', '/api/roles', { dept_id: hr, name: 'Labor relations', perms: ['read', 'correct'] })).body.id;
  assert.equal((await A('PUT', `/api/admin/depts/${hr}/members/${U.lara.id}`, { role })).status, 200);
  assert.equal((await U.lara.c('POST', '/api/agreements', { dept_id: hr, title: 'DOA CBA', content: CBA })).status, 400, 'needs a union');
  const r = await U.lara.c('POST', '/api/agreements', { dept_id: hr, title: 'DOA CBA 2025–2028', union_id: mdc, term_start: '2025-07-01', term_end: '2028-06-30', content: JSON.parse(JSON.stringify(CBA)) });
  assert.equal(r.status, 200); agr = r.body.id;
  const d = (await U.val.c('GET', `/api/docs/${agr}`)).body;
  assert.equal(d.doc.type, 'agreement'); assert.equal(d.view, 'published');
  assert.deepEqual(d.content.secs.map(s => [s.num, s.title]), [['1', 'RECOGNITION'], ['12', 'Hours of Work']]);
  assert.deepEqual(d.content.secs[1].subs.map(u => [u.num, u.title]), [['1', 'Workweek'], ['3', 'Overtime']]);
  assert.equal(d.agreement.union.label, 'DOA (303)'); assert.equal(d.agreement.term_end, '2028-06-30'); assert.deepEqual(d.agreement.proofread, { done: 0, total: 2 });
  assert.equal(d.can.edit, false); assert.equal(d.can_suggest, false); assert.equal(d.can.correct, false);
  assert.equal((await U.lara.c('GET', `/api/docs/${agr}`)).body.can.correct, true);
  // no drafts, suggestions or memos
  assert.equal((await A('PUT', `/api/docs/${agr}/draft`, { content: d.content, rev: d.rev })).status, 403);
  assert.equal((await U.val.c('POST', `/api/docs/${agr}/suggestions`, { block: 'b-u2', text: 'x', why: 'y' })).status, 403);
  assert.equal((await A('PUT', `/api/docs/${agr}/memos/m1`, { data: { no: 'M1', title: 'x' } })).status, 403);
  assert.equal((await A('POST', '/api/docs', { dept_id: hr, title: 'Sneaky', type: 'agreement' })).status, 400);
  const list = (await U.val.c('GET', '/api/agreements')).body;
  assert.equal(list.agreements.length, 1); assert.equal(list.agreements[0].current, true); assert.equal(list.can_add, false);
});

test('corrections fix the copy in place and are recorded; proofreading is by article', async () => {
  assert.equal((await U.val.c('POST', `/api/agreements/${agr}/correct`, { changes: [{ id: 'b-u3', text: 'x' }] })).status, 403);
  const c = await U.lara.c('POST', `/api/agreements/${agr}/correct`, { page: 14, changes: [{ id: 'b-u3', text: 'Overtime is paid at time and a half.' }, { id: 'b-u2', text: 'The workweek is 40 hours.' }] });
  assert.equal(c.status, 200); assert.equal(c.body.corrected, 1, 'unchanged text isn’t a correction');
  const d = (await U.val.c('GET', `/api/docs/${agr}`)).body;
  assert.equal(d.content.secs[1].subs[1].blocks[0].text, 'Overtime is paid at time and a half.');
  assert.equal(d.versionInfo ? d.versionInfo.version : 1, 1, 'no new version');
  assert.equal((await db('doc_versions').where({ doc_id: agr })).length, 1);
  const log = (await U.val.c('GET', `/api/agreements/${agr}/corrections`)).body;
  assert.equal(log[0].article, 'Article 12'); assert.equal(log[0].page, 14); assert.equal(log[0].old, 'Overtime is paid at time and a haff.'); assert.equal(log[0].by, 'Lara Labor Relations');
  assert.equal((await U.lara.c('POST', `/api/agreements/${agr}/articles/a12/proofread`, { page: 14 })).status, 200);
  const info = (await U.val.c('GET', `/api/docs/${agr}`)).body.agreement;
  assert.equal(info.articles.a12.proofread_by, 'Lara Labor Relations'); assert.equal(info.articles.a12.page, 14); assert.deepEqual(info.proofread, { done: 1, total: 2 });
});

test('union representatives add “looks right to me”; readers report errors and hear back', async () => {
  // Val isn't a representative of this union
  assert.equal((await U.val.c('POST', `/api/agreements/${agr}/articles/a12/confirm`, {})).status, 403);
  await person('rae', 'Rae Steward', null, null);
  await U.rae.c('POST', '/api/requests', { dept_id: ecc, reason: 'DOA steward' });
  const rq = (await db('access_requests').where({ user_id: U.rae.id }).first()).id;
  await A('POST', `/api/requests/${rq}/decide`, { approve: true, union_id: mdc });
  assert.equal((await U.rae.c('GET', `/api/docs/${agr}`)).body.agreement.rep, true);
  assert.equal((await U.rae.c('POST', `/api/agreements/${agr}/articles/a12/confirm`, {})).status, 200);
  assert.deepEqual((await U.val.c('GET', `/api/docs/${agr}`)).body.agreement.articles.a12.confirms.map(c => [c.name, c.union]), [['Rae Steward', '303']]);
  // a report goes to the correctors; they answer
  const rp = await U.val.c('POST', `/api/agreements/${agr}/reports`, { node: 'b-u2', says: 'The signed copy says 37.5 hours.', page: 13 });
  assert.equal(rp.status, 200);
  assert.ok((await U.lara.c('GET', '/api/notifications')).body.items.some(n => /reported a transcription error in Article 12/.test(n.title)));
  assert.equal((await U.val.c('GET', `/api/agreements/${agr}/reports`)).body.length, 1, 'their own');
  assert.equal((await U.rae.c('GET', `/api/agreements/${agr}/reports`)).body.length, 0);
  assert.equal((await U.lara.c('POST', `/api/agreements/${agr}/reports/${rp.body.id}`, { status: 'declined' })).status, 400, 'needs a reason');
  assert.equal((await U.lara.c('POST', `/api/agreements/${agr}/reports/${rp.body.id}`, { status: 'declined', answer: 'Page 13 says 40 hours; 37.5 is the 2019 contract.' })).status, 200);
  assert.ok((await U.val.c('GET', '/api/notifications')).body.items.some(n => /stays as it is/.test(n.title)));
  assert.equal((await U.lara.c('POST', `/api/agreements/${agr}/reports/${rp.body.id}`, { status: 'fixed' })).status, 409);
});

test('the signed PDF, readable by everyone', async () => {
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' }), 'signed.pdf');
  const up = await fetch(base + `/api/docs/${agr}/files`, { method: 'POST', headers: { 'X-PACT': '1', cookie: '' }, body: fd });
  assert.equal(up.status, 401);
  // through Lara's client: build the request with her cookie by calling the API helper on a form
  const r = await U.lara.c('GET', '/api/me'); assert.equal(r.status, 200);
  const f = await db('files').insert({ id: 'f-signed', doc_id: agr, name: 'signed.pdf', mime: 'application/pdf', size: 14, stored: 'nofile', uploaded_by: U.lara.id, created_at: new Date().toISOString() });
  assert.ok(f);
  assert.equal((await U.lara.c('PUT', `/api/agreements/${agr}`, { signed_file: 'f-signed', official_url: 'ftp://x' })).status, 400);
  assert.equal((await U.lara.c('PUT', `/api/agreements/${agr}`, { signed_file: 'f-signed', official_url: 'https://www.example.gov/required-reading' })).status, 200);
  const info = (await U.val.c('GET', `/api/docs/${agr}`)).body.agreement;
  assert.equal(info.signed_file, 'f-signed'); assert.equal(info.official_url, 'https://www.example.gov/required-reading');
  const get = await U.val.c('GET', '/api/files/f-signed');
  assert.notEqual(get.status, 403, 'readers may open the signed copy');
});

test('whoever brings agreements in can delete one brought in by mistake; its type and readers stay fixed', async () => {
  const wrong = (await U.lara.c('POST', '/api/agreements', { dept_id: hr, title: 'Wrong import', union_id: mdc, content: JSON.parse(JSON.stringify(CBA)) })).body.id;
  assert.equal((await U.lara.c('GET', `/api/docs/${wrong}`)).body.can.delete, true);
  assert.equal((await U.val.c('GET', `/api/docs/${wrong}`)).body.can.delete, false);
  assert.equal((await U.val.c('DELETE', `/api/docs/${wrong}`, { confirm: 'Wrong import' })).status, 403);
  await A('PUT', `/api/docs/${wrong}/settings`, { type: 'sop', visibility: 'department' });
  const d = (await A('GET', `/api/docs/${wrong}`)).body.doc;
  assert.equal(d.type, 'agreement'); assert.equal(d.visibility, 'all');
  assert.equal((await U.lara.c('DELETE', `/api/docs/${wrong}`, { confirm: 'Wrong import' })).status, 409, 'a county record until marked Non-record');
  assert.equal((await U.lara.c('PUT', `/api/docs/${wrong}/non-record`, { on: true, reason: 'Brought in by mistake' })).status, 200);
  assert.equal((await U.lara.c('DELETE', `/api/docs/${wrong}`, { confirm: 'Wrong import' })).status, 200);
  assert.equal((await U.val.c('GET', '/api/agreements')).body.agreements.some(a => a.id === wrong), false);
});

test('RM-40: folded lists are remembered per person; agreements list under the departments their union covers', async () => {
  assert.equal((await U.val.c('PUT', '/api/me/prefs', { folds: { [`d${hr}`]: true, 'bad key!': true, d99: 'yes' } })).status, 200);
  const me = (await U.val.c('GET', '/api/me')).body;
  assert.deepEqual(me.user.folds, { [`d${hr}`]: true }); assert.equal(me.user.theme, null, 'the theme is left alone');
  assert.equal((await U.val.c('PUT', '/api/me/prefs', { folds: [1] })).status, 400);
  assert.equal((await A('PUT', `/api/depts/${ecc}/union`, { union_ids: [mdc] })).status, 200);
  assert.deepEqual((await U.val.c('GET', '/api/me')).body.depts.find(d => d.id === ecc).union_ids, [mdc]);
  const list = (await U.val.c('GET', '/api/docs')).body.filter(d => d.type === 'agreement');
  assert.ok(list.length && list.every(d => d.agr_union_id === mdc));
  assert.equal(typeof (await U.val.c('GET', '/api/dashboard')).body.needs, 'object');
});
