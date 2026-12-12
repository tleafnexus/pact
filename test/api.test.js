'use strict';
// End-to-end API tests. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-test-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });

function client() {
  let cookie = '';
  return async (method, url, body, raw) => {
    const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw || (body ? JSON.stringify(body) : undefined) });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
const content = () => ({ meta: { org: 'Test' }, refs: [], secs: [
  { id: 's1', title: 'Open section', subs: [{ id: 'u1', title: 'Media', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text: 'Public rule', items: [] }] },
                                         { id: 'u2', title: 'Secret tactics', restricted: true, by: '', date: '', blocks: [{ id: 'b2', type: 'p', text: 'Hidden rule', items: [] }] }] },
  { id: 's2', title: 'Closed section', restricted: true, subs: [{ id: 'u3', title: 'Also hidden', by: '', date: '', blocks: [{ id: 'b3', type: 'p', text: 'x', items: [] }] }] }],
  memos: [{ id: 'm1', no: 'Memo 1', title: 'Public memo', targets: ['b1'], date: '2026-12-01', review: '2027-12-01' },
          { id: 'm2', no: 'Memo 2', title: 'Hidden memo', targets: ['b2'], date: '2026-12-01', review: '2027-12-01' }] });

const A = client(), E = client(), V = client(), O = client(), U = client();
let docId, deptId, ids = {};

test('setup creates the first admin, department and document', async () => {
  assert.equal((await A('GET', '/api/setup')).body.needed, true);
  assert.equal((await A('POST', '/api/setup', { username: 'Admin', name: 'Ada Admin', password: 'short', deptCode: 'ecd', deptName: 'Emergency Communications' })).status, 400);
  const r = await A('POST', '/api/setup', { username: 'Admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ecd', deptName: 'Emergency Communications', sample: { title: 'ECD SOP', content: content() } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await A('GET', '/api/setup')).body.needed, false);
  const me = await A('GET', '/api/me');
  assert.equal(me.body.user.username, 'admin'); deptId = me.body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
});

test('requests without the X-PACT header are refused', async () => {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('admin creates users and assigns roles', async () => {
  for (const [u, n] of [['editor', 'Ed Editor'], ['viewer', 'Vi Viewer'], ['other', 'Ollie Other'], ['steward', 'Sam Steward']]) {
    const r = await A('POST', '/api/admin/users', { username: u, name: n, password: 'password123' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); ids[u] = r.body.id;
  }
  const other = await A('POST', '/api/admin/depts', { code: 'FIRE', name: 'Fire' });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.editor}`, { role: 'editor' });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.viewer}`, { role: 'viewer' });
  await A('PUT', `/api/admin/depts/${other.body.id}/members/${ids.other}`, { role: 'admin' });
  for (const [c, u] of [[E, 'editor'], [V, 'viewer'], [O, 'other'], [U, 'steward']]) assert.equal((await c('POST', '/api/login', { username: u, password: 'password123' })).status, 200);
  assert.equal((await E('POST', '/api/admin/users', { username: 'x', name: 'x', password: 'password123' })).status, 403);
});

test('unpublished document: editors see the draft, others see nothing', async () => {
  assert.equal((await E('GET', `/api/docs/${docId}`)).body.view, 'draft');
  assert.equal((await V('GET', `/api/docs/${docId}`)).status, 404);
  assert.equal((await O('GET', `/api/docs/${docId}`)).status, 404);
});

test('drafts save with conflict detection and lock when submitted', async () => {
  const d = (await E('GET', `/api/docs/${docId}`)).body;
  const c = d.content; c.secs[0].subs[0].blocks[0].text = 'Public rule, edited';
  const ok = await E('PUT', `/api/docs/${docId}/draft`, { content: c, rev: d.rev });
  assert.equal(ok.status, 200);
  assert.equal((await A('PUT', `/api/docs/${docId}/draft`, { content: c, rev: d.rev })).status, 409);
  assert.equal((await V('PUT', `/api/docs/${docId}/draft`, { content: c, rev: ok.body.rev })).status, 404);
  assert.equal((await E('POST', `/api/docs/${docId}/submit`, { note: 'Ready' })).status, 200);
  assert.equal((await E('PUT', `/api/docs/${docId}/draft`, { content: c, rev: ok.body.rev })).status, 423);
  assert.equal((await E('POST', `/api/docs/${docId}/publish`)).status, 403);
});

test('approver publishes; changed subsections get the approver and date', async () => {
  const r = await A('POST', `/api/docs/${docId}/publish`, { note: 'First release' });
  assert.equal(r.status, 200); assert.equal(r.body.version, 1); assert.equal(r.body.changed, 3);
  const pub = (await V('GET', `/api/docs/${docId}`)).body;
  assert.equal(pub.view, 'published'); assert.equal(pub.content.secs[0].subs[0].by, 'Ada Admin');
  // second publish with one change stamps one subsection
  const d = (await E('GET', `/api/docs/${docId}`)).body; d.content.secs[0].subs[0].title = 'Media policy';
  await E('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`)).body.changed, 1);
});

test('department-only parts become placeholders for outsiders; numbering survives', async () => {
  const inside = (await V('GET', `/api/docs/${docId}`)).body;
  assert.equal(inside.filtered, false); assert.equal(inside.memos.length, 2);
  const out = (await O('GET', `/api/docs/${docId}`)).body;
  assert.equal(out.filtered, true);
  assert.equal(out.content.secs.length, 2); assert.equal(out.content.secs[0].subs.length, 2);
  assert.equal(out.content.secs[0].subs[1].placeholder, true); assert.equal(out.content.secs[0].subs[1].blocks.length, 0);
  assert.equal(out.content.secs[1].title, ''); assert.equal(out.content.secs[1].subs[0].placeholder, true);
  assert.ok(!JSON.stringify(out.content).includes('Hidden rule'));
  assert.ok(!JSON.stringify(out.content).includes('Secret tactics'));
  assert.deepEqual(out.memos.map(m => m.no), ['Memo 1']);
  assert.equal((await O('GET', `/api/docs/${docId}/versions`)).status, 403);
});

test('department-visibility documents stay inside the department', async () => {
  const r = await E('POST', '/api/docs', { dept_id: deptId, title: 'Training notes', type: 'training' });
  await A('POST', `/api/docs/${r.body.id}/publish`);
  assert.equal((await V('GET', `/api/docs/${r.body.id}`)).status, 200);
  assert.equal((await O('GET', `/api/docs/${r.body.id}`)).status, 404);
  assert.equal((await O('POST', '/api/docs', { dept_id: deptId, title: 'Nope' })).status, 403);
});

test('memos: editors write, approvers decide, delete only when closed', async () => {
  const w = await E('PUT', `/api/docs/${docId}/memos/m3`, { data: { no: 'Memo 3', title: 'Temp', targets: ['b1'], date: '2026-12-10', days: 30 } });
  assert.equal(w.status, 200); assert.equal(w.body.expires, '2027-01-09');
  assert.equal((await E('PUT', `/api/docs/${docId}/memos/m3`, { action: 'rescind' })).status, 403);
  assert.equal((await A('DELETE', `/api/docs/${docId}/memos/m3`)).status, 409);
  assert.equal((await A('PUT', `/api/docs/${docId}/memos/m3`, { action: 'rescind' })).body.state, 'rescinded');
  assert.equal((await A('DELETE', `/api/docs/${docId}/memos/m3`)).status, 200);
  assert.equal((await V('PUT', `/api/docs/${docId}/memos/m4`, { data: { no: 'x' } })).status, 403);
});

test('memo files: upload, attach, and access follows memo visibility', async () => {
  const fd = new FormData(); fd.append('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), 'memo.pdf');
  const up = await E('POST', `/api/docs/${docId}/files`, null, fd); assert.equal(up.status, 200, JSON.stringify(up.body));
  const bad = new FormData(); bad.append('file', new Blob(['x'], { type: 'text/html' }), 'x.html');
  assert.equal((await E('POST', `/api/docs/${docId}/files`, null, bad)).status, 400);
  await E('PUT', `/api/docs/${docId}/memos/m2`, { data: { file: up.body } }); // m2 targets a restricted paragraph
  assert.equal((await V('GET', `/api/files/${up.body.id}`)).status, 200);
  assert.equal((await O('GET', `/api/files/${up.body.id}`)).status, 404);
});

test('access requests: steward asks, admin grants, scope controls restricted parts', async () => {
  assert.equal((await U('POST', '/api/requests', { dept_id: deptId, reason: '' })).status, 400);
  assert.equal((await U('POST', '/api/requests', { dept_id: deptId, reason: 'Union steward for dispatchers' })).status, 200);
  assert.equal((await U('POST', '/api/requests', { dept_id: deptId, reason: 'again' })).status, 409);
  assert.equal((await O('GET', '/api/requests')).body.length, 0); // other dept admin can't see it
  const reqs = (await A('GET', '/api/requests')).body; assert.equal(reqs.length, 1);
  assert.equal((await O('POST', `/api/requests/${reqs[0].id}/decide`, { approve: true })).status, 403);
  assert.equal((await A('POST', `/api/requests/${reqs[0].id}/decide`, { approve: true, scope: 'restricted', expires_on: '2027-12-31' })).status, 200);
  const d = (await U('GET', `/api/docs/${docId}`)).body;
  assert.equal(d.filtered, false); assert.equal(d.view, 'published');
  const g = (await A('GET', '/api/grants')).body[0];
  await A('PUT', `/api/grants/${g.id}`, { scope: 'published' });
  assert.equal((await U('GET', `/api/docs/${docId}`)).body.filtered, true);
  await A('PUT', `/api/grants/${g.id}`, { expires_on: '2020-01-01' });
  const tr = await E('POST', '/api/docs', { dept_id: deptId, title: 'Internal', type: 'training' });
  await A('POST', `/api/docs/${tr.body.id}/publish`);
  assert.equal((await U('GET', `/api/docs/${tr.body.id}`)).status, 404); // grants never open department documents
});

test('audit log records actions; only admins can read it', async () => {
  const a = (await A('GET', '/api/audit')).body;
  for (const act of ['setup', 'doc.publish', 'memo.rescind', 'access.approve', 'role.change']) assert.ok(a.some(x => x.action === act), act);
  assert.equal((await E('GET', '/api/audit')).status, 403);
});

test('password changes and deactivation end access', async () => {
  assert.equal((await V('POST', '/api/me/password', { current: 'wrong', password: 'newpassword1' })).status, 400);
  assert.equal((await V('POST', '/api/me/password', { current: 'password123', password: 'newpassword1' })).status, 200);
  await A('PUT', `/api/admin/users/${ids.viewer}`, { active: false });
  assert.equal((await V('GET', '/api/me')).status, 401);
  assert.equal((await A('PUT', `/api/admin/users/1`, { active: false })).status, 400);
});
