'use strict';
// RM-48 Practice departments.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-practice-'));
const { app, migrate, H } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), Pa = client(), Ed = client(), Hr = client(), Tr = client();
const sub = (id, title, text, x) => ({ id, title, by: 'Real Approver', date: '2026-01-02', blocks: [{ id: 'b' + id, type: 'p', text, items: [] }], ...(x || {}) });
let ecc, prac, hr, real, pid, ids = {};

test('setting up: only a new or empty department becomes Practice; roles can mirror a real department', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  prac = (await A('POST', '/api/admin/depts', { code: 'PRAC', name: '911 Practice' })).body.id;
  hr = (await A('POST', '/api/admin/depts', { code: 'HR', name: 'Human Resources' })).body.id;
  for (const [u, f, l] of [['pat', 'Pat', 'Approver'], ['ed', 'Ed', 'Editor'], ['hra', 'Hal', 'Resources'], ['tr', 'Tia', 'Trainee']]) ids[u] = (await A('POST', '/api/admin/users', { username: u, first_name: f, last_name: l, password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${ecc}/members/${ids.pat}`, { role: 'approver' });
  await A('PUT', `/api/admin/depts/${ecc}/members/${ids.ed}`, { role: 'editor' });
  await A('PUT', `/api/admin/depts/${hr}/members/${ids.hra}`, { role: 'approver' });
  await A('PUT', `/api/admin/depts/${prac}/members/${ids.tr}`, { role: 'approver' }); // a trainee approver in Practice only
  for (const [c, u] of [[Pa, 'pat'], [Ed, 'ed'], [Hr, 'hra'], [Tr, 'tr']]) await c('POST', '/api/login', { username: u, password: 'password123' });
  real = (await A('POST', '/api/docs', { dept_id: ecc, title: 'Radio SOP', type: 'sop', content: { meta: {}, refs: [], secs: [
    { id: 's1', title: 'Radio', subs: [sub('u1', 'Channels', 'Use TAC 2.'), sub('u2', 'Staff phones', 'Call 555-0100.', { restricted: true })] }] } })).body.id;
  await A('POST', `/api/docs/${real}/publish`, { approve_rest: true });
  assert.equal((await A('PUT', `/api/admin/depts/${ecc}/practice`, { practice: true })).status, 409, 'a department with documents can’t become Practice');
  assert.equal((await Pa('PUT', `/api/admin/depts/${prac}/practice`, { practice: true })).status, 403);
  assert.equal((await A('PUT', `/api/admin/depts/${prac}/practice`, { practice: true, practice_of: ecc, clean_days: 30 })).status, 200);
  const me = (await Ed('GET', '/api/me')).body.depts.find(d => d.id === prac);
  assert.deepEqual([me.practice, me.has_role, me.role], [true, true, 'editor'], 'ECC’s editor is an editor in Practice too');
  assert.equal((await Hr('GET', '/api/me')).body.depts.find(d => d.id === prac).has_role, false);
});

test('a practice copy of a real document: no department-only parts, chain shape kept with trainees', async () => {
  await A('PUT', `/api/docs/${real}/chain`, { mode: 'order', steps: [ids.pat, ids.hra] }).catch(() => {});
  await db('docs').where({ id: real }).update({ chain: JSON.stringify({ mode: 'order', steps: [ids.pat, ids.hra] }) });
  assert.equal((await Hr('POST', `/api/docs/${real}/practice-copy`, { dept_id: prac })).status, 403, 'needs an editor role in Practice');
  const r = await Pa('POST', `/api/docs/${real}/practice-copy`, { dept_id: prac });
  assert.equal(r.status, 200); assert.equal(r.body.dropped, 1); assert.equal(r.body.replaced, 1);
  pid = r.body.id;
  const d = (await Pa('GET', `/api/docs/${pid}`)).body;
  assert.equal(d.doc.practice, true); assert.equal(d.doc.published_version, 1);
  assert.deepEqual(d.content.secs[0].subs.map(u => u.id), ['u1'], 'the staff phone list stays out');
  const row = await db('docs').where({ id: pid }).first();
  assert.deepEqual(JSON.parse(row.chain).steps, [ids.pat], 'HR’s approver, who isn’t in Practice, is left out');
  assert.equal(H.isRecord(row), false, 'published, but not a record');
});

test('only people with a role in Practice see it: not other departments, not site admins as such', async () => {
  const has = async c => (await c('GET', '/api/docs')).body.some(d => d.id === pid);
  assert.equal(await has(Ed), true); assert.equal(await has(Tr), true);
  assert.equal(await has(Hr), false);
  assert.equal(await has(A), true, 'the site admin holds a role in ECC, which Practice mirrors');
  // a site admin with no role there doesn't see it
  const a2 = (await A('POST', '/api/admin/users', { username: 'ad2', first_name: 'Al', last_name: 'Second', password: 'password123', is_admin: true })).body.id;
  await db('users').where({ id: a2 }).update({ is_admin: true });
  const A2 = client(); await A2('POST', '/api/login', { username: 'ad2', password: 'password123' });
  assert.equal(await has(A2), false);
  assert.ok([403, 404].includes((await Hr('GET', `/api/docs/${pid}`)).status));
  const s = (await Hr('GET', '/api/search?q=TAC')).body;
  assert.ok(!JSON.stringify(s).includes(`"id":${pid}`), 'not in search for outsiders');
});

test('everything works as usual, with notices labeled Practice and only for practice members', async () => {
  const d = (await Ed('GET', `/api/docs/${pid}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = 'Use TAC 3.';
  assert.equal((await Ed('PUT', `/api/docs/${pid}/draft`, { content: d.content, rev: d.rev })).status, 200);
  assert.equal((await Ed('POST', `/api/docs/${pid}/submit`, {})).status, 200);
  const notes = await db('notifications').where({ doc_id: pid });
  assert.ok(notes.length > 0 && notes.every(n => n.title.startsWith('Practice: ')), 'labeled');
  assert.ok(!notes.some(n => n.user_id === ids.hra || n.user_id === 1), 'never HR’s approver or the site admin');
  assert.ok(notes.some(n => n.user_id === ids.pat), 'the chain’s approver is told');
  assert.equal((await Pa('POST', `/api/docs/${pid}/approve`, {})).status, 200, 'the chain approver approves');
  const pb = await Pa('POST', `/api/docs/${pid}/publish`, { approve_rest: true });
  assert.equal(pb.status, 200, 'published as usual');
  // with no chain, a trainee approver in Practice decides
  await db('docs').where({ id: pid }).update({ chain: null });
  const d2 = (await Ed('GET', `/api/docs/${pid}`)).body; d2.content.secs[0].subs[0].blocks[0].text = 'Use TAC 4.';
  await Ed('PUT', `/api/docs/${pid}/draft`, { content: d2.content, rev: d2.rev }); await Ed('POST', `/api/docs/${pid}/submit`, {});
  assert.ok((await db('notifications').where({ doc_id: pid, user_id: ids.tr })).length, 'the trainee approver is told');
  assert.equal((await Tr('POST', `/api/docs/${pid}/publish`, { approve_rest: true })).status, 200, 'a trainee approves and publishes');
  assert.equal((await A('POST', `/api/docs/${pid}/holds`, { ref: 'L-1' })).status, 409, 'no legal holds');
});

test('copy to a real department, then reset; Practice can’t be switched off while it has documents', async () => {
  assert.equal((await Ed('POST', `/api/docs/${pid}/copy-to-real`, { dept_id: prac })).status, 400);
  assert.equal((await Ed('POST', `/api/docs/${pid}/copy-to-real`, { dept_id: hr })).status, 403);
  const c = await Ed('POST', `/api/docs/${pid}/copy-to-real`, { dept_id: ecc });
  assert.equal(c.status, 200);
  const n = (await Ed('GET', `/api/docs/${c.body.id}`)).body;
  assert.equal(n.doc.practice, false); assert.equal(n.doc.published_version, null, 'a fresh draft for real approval');
  assert.equal(n.content.secs[0].subs[0].blocks[0].text, 'Use TAC 4.');
  assert.equal(n.content.secs[0].subs[0].by, undefined, 'practice approvals don’t come along');
  assert.equal((await A('PUT', `/api/admin/depts/${prac}/practice`, { practice: false })).status, 409);
  assert.equal((await A('POST', `/api/admin/depts/${prac}/practice/reset`, { confirm: 'nope' })).status, 400);
  const r = await A('POST', `/api/admin/depts/${prac}/practice/reset`, { confirm: 'prac' });
  assert.equal(r.status, 200); assert.equal(r.body.removed, 1);
  assert.equal((await db('docs').where({ dept_id: prac })).length, 0);
  // clean-up of documents untouched for the chosen days
  const p2 = (await Pa('POST', `/api/docs/${real}/practice-copy`, { dept_id: prac })).body.id;
  await db('docs').where({ id: p2 }).update({ updated_at: new Date(Date.now() - 40 * 864e5).toISOString() });
  assert.equal(await H.practiceTick(), 1);
  const acts = (await db('audit').where('action', 'like', '%practice%').select('action')).map(a => a.action);
  assert.deepEqual(acts, ['dept.practice', 'doc.practice_copy', 'doc.from_practice', 'dept.practice_reset', 'doc.practice_copy']);
});
