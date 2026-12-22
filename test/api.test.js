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
  const r = await A('POST', '/api/setup', { username: 'Admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'bcecc', deptName: 'Emergency Communications', sample: { title: 'Dispatch SOP', content: content() } });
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
  const blocked = await A('POST', `/api/docs/${docId}/publish`, { note: 'First release' });
  assert.equal(blocked.status, 409); assert.equal(blocked.body.open.length, 3);
  const r = await A('POST', `/api/docs/${docId}/publish`, { note: 'First release', approve_rest: true });
  assert.equal(r.status, 200); assert.equal(r.body.version, 1); assert.equal(r.body.changed, 3);
  const pub = (await V('GET', `/api/docs/${docId}`)).body;
  assert.equal(pub.view, 'published'); assert.equal(pub.content.secs[0].subs[0].by, 'Ada Admin');
  // second publish with one change stamps one subsection
  const d = (await E('GET', `/api/docs/${docId}`)).body; d.content.secs[0].subs[0].title = 'Media policy';
  await E('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).body.changed, 1);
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
  const ov = await O('GET', `/api/docs/${docId}/versions`);
  assert.equal(ov.status, 200); assert.equal(ov.body[0].note, undefined); // readers see history, not internal notes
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

test('section sign-off gates publishing and resets when a section is edited again', async () => {
  const d = (await E('GET', `/api/docs/${docId}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = 'Public rule, second edit';
  d.content.secs[0].subs[0].note = 'Clearer wording';
  d.content.secs[0].subs.push({ id: 'u9', title: 'New subsection', by: '', date: '', blocks: [{ id: 'b9', type: 'p', text: 'Brand new', items: [] }] });
  const sv = await E('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev });
  const rv = (await A('GET', `/api/docs/${docId}`)).body.review;
  assert.deepEqual(rv.map(c => c.kind).sort(), ['added', 'changed']);
  assert.equal((await E('POST', `/api/docs/${docId}/review`, { sub_id: 'u1' })).status, 403);
  assert.equal((await A('POST', `/api/docs/${docId}/review`, { sub_id: 'u1' })).status, 200);
  assert.equal((await A('POST', `/api/docs/${docId}/publish`)).body.open.length, 1);
  // editing u1 again invalidates its sign-off
  const d2 = (await E('GET', `/api/docs/${docId}`)).body;
  d2.content.secs[0].subs[0].blocks[0].text += '!';
  await E('PUT', `/api/docs/${docId}/draft`, { content: d2.content, rev: d2.rev });
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.review.filter(c => c.approved).length, 0);
  await A('POST', `/api/docs/${docId}/review`, { sub_id: 'u1' });
  await A('POST', `/api/docs/${docId}/review`, { sub_id: 'u9' });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { effective_on: '2020-01-01' })).status, 400);
  const fut = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  const pub = await A('POST', `/api/docs/${docId}/publish`, { effective_on: fut });
  assert.equal(pub.status, 200, JSON.stringify(pub.body)); assert.equal(pub.body.version, 3);
  // scheduled: readers still get version 2; members see the upcoming one
  const rr = await O('GET', `/api/docs/${docId}`); const reader = rr.body; assert.equal(rr.status, 200, JSON.stringify(rr.body));
  assert.equal(reader.version, 2); assert.equal(reader.doc.upcoming, undefined);
  const member = (await E('GET', `/api/docs/${docId}`)).body;
  assert.equal(member.view, 'draft'); assert.equal(member.doc.published_version, 2); assert.equal(member.doc.upcoming.version, 3);
  assert.equal((await O('GET', `/api/docs/${docId}?version=3`)).status, 404);
  const v3 = (await A('GET', `/api/docs/${docId}?version=3`)).body.content;
  assert.equal(v3.secs[0].subs[0].by, 'Ada Admin'); assert.equal(v3.secs[0].subs[0].date, fut);
  assert.equal(v3.secs[0].subs[0].note, 'Clearer wording');
  const draft = (await E('GET', `/api/docs/${docId}`)).body;
  assert.equal(draft.content.secs[0].subs[0].note, undefined); // reasons reset for the next round
  assert.equal(draft.review.length, 0);
});

test('changes since a version and the history of one paragraph', async () => {
  const ch = (await A('GET', `/api/docs/${docId}/changes?since=1&upto=3`)).body;
  assert.equal(ch.since, 1); assert.ok(ch.base.secs);
  assert.deepEqual(ch.notes.map(n => n.note), ['Clearer wording']);
  const tr = (await A('GET', `/api/docs/${docId}/trace/b1`)).body;
  assert.deepEqual(tr.map(t => [t.version, t.change]), [[1, 'added'], [3, 'revised']]);
  assert.equal(tr[1].note, 'Clearer wording'); assert.ok(tr[1].was.startsWith('Public rule'));
  // outsiders: only versions in effect, and nothing from restricted parts
  assert.equal((await O('GET', `/api/docs/${docId}/changes?since=1&upto=3`)).body.notes.length, 0);
  assert.deepEqual((await O('GET', `/api/docs/${docId}/trace/b2`)).body, []);
});

test('an existing approved SOP can be issued as version 1 with its original dates', async () => {
  const content = { meta: { start: 5 }, refs: [], secs: [{ id: 'x1', title: 'Old section', subs: [{ id: 'y1', title: 'Old policy', by: '', date: '2017-12-11', blocks: [{ id: 'z1', type: 'p', text: 'As approved in 2017', items: [] }] }] }] };
  const r = await E('POST', '/api/docs', { dept_id: deptId, title: 'Imported SOP', type: 'sop', content });
  assert.equal((await E('POST', `/api/docs/${r.body.id}/publish`, { baseline: true })).status, 403);
  const b = await A('POST', `/api/docs/${r.body.id}/publish`, { baseline: true });
  assert.equal(b.status, 200); assert.equal(b.body.version, 1);
  const v1 = (await O('GET', `/api/docs/${r.body.id}`)).body;
  assert.equal(v1.content.secs[0].subs[0].date, '2017-12-11'); assert.equal(v1.content.secs[0].subs[0].by, '');
  assert.equal(v1.versionInfo.effective_on, '2017-12-11'); // the cover shows the original approval date, not upload day
  assert.equal((await A('POST', `/api/docs/${r.body.id}/publish`, { baseline: true })).status, 409);
  // the next revision is compared against the baseline
  const d = (await E('GET', `/api/docs/${r.body.id}`)).body;
  assert.equal(d.review.length, 0);
  d.content.secs[0].subs[0].blocks[0].text = 'Revised in PACT';
  await E('PUT', `/api/docs/${r.body.id}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await A('GET', `/api/docs/${r.body.id}`)).body.review.length, 1);
});

test('baseline can fill one approver name for every blank subsection; preamble is not numbered', async () => {
  const content = { meta: { start: 1 }, refs: [], secs: [
    { id: 'pa', title: 'Mission and Values', pre: true, subs: [{ id: 'pm', title: 'Mission Statement', by: '', date: '2017-12-11', blocks: [{ id: 'pp', type: 'p', text: 'We serve', items: [] }] }] },
    { id: 's1', title: 'General', subs: [
      { id: 'u1', title: 'Purpose', by: '', date: '2017-12-11', blocks: [{ id: 'q1', type: 'p', text: 'First rule', items: [] }] },
      { id: 'u2', title: 'Signed', by: 'Someone Else', date: '', blocks: [] }] }] };
  const r = await E('POST', '/api/docs', { dept_id: deptId, title: 'Preamble SOP', type: 'sop', content });
  const b = await A('POST', `/api/docs/${r.body.id}/publish`, { baseline: true, fill_by: 'Director 2017', fill_on: '2017-12-11' });
  assert.equal(b.status, 200); assert.equal(b.body.filled, 3);
  const subs = (await O('GET', `/api/docs/${r.body.id}`)).body.content.secs.flatMap(s => s.subs);
  assert.deepEqual(subs.map(u => [u.by, u.date]), [['Director 2017', '2017-12-11'], ['Director 2017', '2017-12-11'], ['Someone Else', '2017-12-11']]);
  // numbering starts after the preamble: Purpose is 1.1, the mission paragraph goes by its title
  const { labels } = require('../server/changes');
  const L = labels(content);
  assert.equal(L.get('u1').label, '1.1'); assert.equal(L.get('q1').label, '1.1.1');
  assert.equal(L.get('pm').label, 'Mission Statement'); assert.equal(L.get('pp').label, 'Mission Statement ¶1');
});

test('an imported version 1 can be corrected in place until version 2 is published', async () => {
  const content = { meta: {}, refs: [], secs: [{ id: 'cs', title: 'Front', subs: [{ id: 'cu', title: 'Values', by: 'Dir', date: '2017-12-11', blocks: [{ id: 'cb', type: 'p', text: 'Good text', items: [] }, { id: 'cj', type: 'p', text: 'kw |.', items: [] }] }] }] };
  const r = await E('POST', '/api/docs', { dept_id: deptId, title: 'Correctable SOP', type: 'sop', content });
  const id = r.body.id;
  await A('POST', `/api/docs/${id}/publish`, { baseline: true });
  let d = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal(d.doc.baseline_fixable, true);
  // fix the import: drop the OCR fragment, add the missing page
  d.content.secs[0].subs[0].blocks.pop();
  d.content.secs[0].subs.push({ id: 'ce', title: 'Code of Ethics', by: '', date: '', blocks: [{ id: 'cf', type: 't', text: 'Ethics', items: [] }] });
  await E('PUT', `/api/docs/${id}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await E('POST', `/api/docs/${id}/publish`, { correct_baseline: true, note: 'fix' })).status, 403);
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { correct_baseline: true, note: '' })).status, 400);
  const c = await A('POST', `/api/docs/${id}/publish`, { correct_baseline: true, note: 'Restored Code of Ethics; removed OCR fragment', fill_by: 'Dir', fill_on: '2017-12-11' });
  assert.equal(c.status, 200); assert.equal(c.body.filled, 1);
  const v = (await O('GET', `/api/docs/${id}`)).body;
  assert.equal(v.version, 1); assert.equal(v.versionInfo.effective_on, '2017-12-11');
  assert.deepEqual(v.content.secs[0].subs.map(u => [u.title, u.by, u.date]), [['Values', 'Dir', '2017-12-11'], ['Code of Ethics', 'Dir', '2017-12-11']]);
  assert.equal(v.content.secs[0].subs[0].blocks.length, 1);
  assert.match(v.versionInfo.note, /Corrected .*Restored Code of Ethics/);
  d = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal(d.review.length, 0); // nothing left marked as changed
  // once version 2 is out, version 1 is history and can't be corrected
  d.content.secs[0].subs[0].blocks[0].text = 'Better text';
  await E('PUT', `/api/docs/${id}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { approve_rest: true })).body.version, 2);
  assert.equal((await A('GET', `/api/docs/${id}`)).body.doc.baseline_fixable, false);
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { correct_baseline: true, note: 'late fix' })).status, 409);
});

test('read-access requests: approvers decide by default; each department picks who can', async () => {
  const S = client(), R = client();
  for (const [c, u, n] of [[S, 'super', 'Sue Supervisor'], [R, 'rep', 'Ray Rep']]) {
    ids[u] = (await A('POST', '/api/admin/users', { username: u, name: n, password: 'password123' })).body.id;
    assert.equal((await c('POST', '/api/login', { username: u, password: 'password123' })).status, 200);
  }
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.super}`, { role: 'approver' });
  assert.equal((await R('POST', '/api/requests', { dept_id: deptId, reason: 'Union rep' })).status, 200);
  // the Documents page count, for people who can decide
  const me = (await S('GET', '/api/me')).body;
  assert.equal(me.requests_waiting, 1);
  assert.equal(me.depts.find(d => d.id === deptId).can_grant, true);
  assert.equal((await E('GET', '/api/me')).body.requests_waiting, 0);
  assert.equal((await E('GET', '/api/requests')).body.length, 0);
  // only a department admin changes the setting
  assert.equal((await S('PUT', `/api/admin/depts/${deptId}`, { grant_role: 'editor' })).status, 403);
  assert.equal((await A('PUT', `/api/admin/depts/${deptId}`, { grant_role: 'viewer' })).status, 400);
  assert.equal((await A('PUT', `/api/admin/depts/${deptId}`, { grant_role: 'admin' })).status, 200);
  assert.equal((await S('GET', '/api/requests')).body.length, 0);
  const rid = (await A('GET', '/api/requests')).body.find(r => r.username === 'rep').id;
  assert.equal((await S('POST', `/api/requests/${rid}/decide`, { approve: true })).status, 403);
  assert.equal((await A('PUT', `/api/admin/depts/${deptId}`, { grant_role: 'editor' })).status, 200);
  assert.equal((await E('GET', '/api/requests')).body.length, 1);
  assert.equal((await A('PUT', `/api/admin/depts/${deptId}`, { grant_role: 'approver' })).status, 200);
  assert.equal((await S('POST', `/api/requests/${rid}/decide`, { approve: true })).status, 200);
  assert.equal((await S('GET', '/api/me')).body.requests_waiting, 0);
  const g = (await S('GET', '/api/grants')).body.find(x => x.username === 'rep');
  assert.ok(g); assert.equal((await S('PUT', `/api/grants/${g.id}`, { revoke: true })).status, 200);
  assert.equal((await S('GET', '/api/audit')).status, 403); // still not an admin
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'dept.grant_role'));
});

test('department admins can delete a document after typing its title', async () => {
  const r = await E('POST', '/api/docs', { dept_id: deptId, title: 'Throwaway test', type: 'other' });
  const id = r.body.id;
  await A('POST', `/api/docs/${id}/publish`, { approve_rest: true });
  const fd = new FormData(); fd.append('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), 'memo.pdf');
  const up = await E('POST', `/api/docs/${id}/files`, null, fd);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const fid = up.body.id;
  assert.equal((await E('DELETE', `/api/docs/${id}`, { confirm: 'Throwaway test' })).status, 403); // editors can't
  assert.equal((await A('DELETE', `/api/docs/${id}`, { confirm: 'Throwaway' })).status, 400);  // title must match
  assert.equal((await A('DELETE', `/api/docs/${id}`, { confirm: 'Throwaway test', reason: 'test doc' })).status, 409, 'published, so a county record (RM-32.3)');
  assert.equal((await A('PUT', `/api/docs/${id}/non-record`, { on: true, reason: 'Test document' })).status, 200);
  assert.equal((await A('DELETE', `/api/docs/${id}`, { confirm: 'Throwaway test', reason: 'test doc' })).status, 200);
  assert.equal((await A('GET', `/api/docs/${id}`)).status, 404);
  assert.equal((await A('GET', `/api/files/${fid}`)).status, 404);
  assert.ok(!(await A('GET', '/api/docs')).body.some(d => d.id === id));
  const log = (await A('GET', '/api/audit')).body.find(a => a.action === 'doc.delete');
  assert.ok(log && /Throwaway test/.test(log.detail));
});

test('logos: county default, department logos set by approvers and admins', async () => {
  const S2 = client();
  const get = async (c, url) => { const r = await c('GET', url); return r.status; };
  const sid = (await A('POST', '/api/admin/users', { username: 'logoappr', name: 'Lo Go', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${deptId}/members/${sid}`, { role: 'approver' });
  assert.equal((await S2('POST', '/api/login', { username: 'logoappr', password: 'password123' })).status, 200);
  assert.equal(await get(S2, `/api/logo/dept/${deptId}`), 404); // nothing set yet
  const png = 'data:image/png;base64,' + Buffer.from('\x89PNG\r\n\x1a\nfake').toString('base64');
  const png2 = 'data:image/png;base64,' + Buffer.from('\x89PNG\r\n\x1a\nother').toString('base64');
  assert.equal((await E('PUT', '/api/site/logo', { logo: png })).status, 403);
  assert.equal((await A('PUT', '/api/site/logo', { logo: 'data:text/html;base64,PGI+' })).status, 400);
  assert.equal((await A('PUT', '/api/site/logo', { logo: png })).status, 200);
  const me = (await S2('GET', '/api/me')).body;
  assert.ok(me.county_logo_v); assert.equal(me.depts.find(d => d.id === deptId).logo_v, null);
  // a department without its own logo serves the county logo
  const img = await S2('GET', `/api/logo/dept/${deptId}`);
  assert.equal(img.status, 200); assert.match(img.body, /fake/);
  // editors can't change the department logo; approvers can
  assert.equal((await E('PUT', `/api/depts/${deptId}/logo`, { logo: png2 })).status, 403);
  assert.equal((await S2('PUT', `/api/depts/${deptId}/logo`, { logo: png2 })).status, 200);
  assert.ok((await S2('GET', '/api/me')).body.depts.find(d => d.id === deptId).logo_v);
  assert.equal((await O('PUT', `/api/depts/${deptId}/logo`, { logo: png })).status, 403); // other department's admin
  assert.equal((await S2('PUT', `/api/depts/${deptId}/logo`, { logo: null })).status, 200); // back to the county logo
  assert.equal((await S2('GET', '/api/me')).body.depts.find(d => d.id === deptId).logo_v, null);
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'dept.logo'));
});

test('review assignments: read-only draft access, private reports, publish asks about open reviews', async () => {
  const content = { meta: {}, refs: [], secs: [
    { id: 'rs', title: 'Radio', subs: [
      { id: 'ra', title: 'Fire dispatch', by: '', date: '', blocks: [{ id: 'rb', type: 'p', text: 'Old fire rule', items: [] }] },
      { id: 'rc', title: 'Staffing', by: '', date: '', restricted: true, blocks: [{ id: 'rd', type: 'p', text: 'Secret staffing', items: [] }] },
      { id: 'rx', title: 'Other', by: '', date: '', restricted: true, blocks: [{ id: 're', type: 'p', text: 'Hidden', items: [] }] }] }] };
  const id = (await E('POST', '/api/docs', { dept_id: deptId, title: 'Reviewed SOP', type: 'sop', content })).body.id;
  await A('POST', `/api/docs/${id}/publish`, { baseline: true });
  let d = (await E('GET', `/api/docs/${id}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = 'New fire rule';
  await E('PUT', `/api/docs/${id}/draft`, { content: d.content, rev: d.rev });
  // a Fire representative from another department
  const F = client();
  const fid = (await A('POST', '/api/admin/users', { username: 'firerep', name: 'Fran Fire', password: 'password123' })).body.id;
  assert.equal((await F('POST', '/api/login', { username: 'firerep', password: 'password123' })).status, 200);
  assert.equal((await F('GET', `/api/docs/${id}?view=draft`)).body.view, 'published'); // no draft access yet
  assert.equal((await E('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: ['ra'] })).status, 403); // editors can't assign
  assert.equal((await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: [] })).status, 400);
  const asg = await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: ['ra', 'rc'], due_on: '2099-01-31', note: 'Fire wording, please' });
  assert.equal(asg.status, 200); assert.equal(asg.body.outside, true);
  assert.equal((await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: ['ra'] })).status, 409); // one per person per draft
  // the reviewer reads the draft, including the department-only part assigned to them, but not other department-only parts
  const rd = (await F('GET', `/api/docs/${id}`)).body;
  assert.equal(rd.view, 'draft'); assert.equal(rd.can.edit, false); assert.equal(rd.review, null);
  assert.equal(rd.assignment.id, asg.body.id); assert.deepEqual(rd.assignment.subs, ['ra', 'rc']);
  const subs = rd.content.secs[0].subs;
  assert.equal(subs[0].blocks[0].text, 'New fire rule'); assert.equal(subs[1].blocks[0].text, 'Secret staffing'); assert.equal(subs[2].placeholder, true);
  assert.equal(rd.base.secs[0].subs[2].placeholder, true);
  assert.equal((await F('PUT', `/api/docs/${id}/draft`, { content: rd.content, rev: rd.rev })).status, 403);
  assert.equal((await F('GET', '/api/assignments/mine')).body.length, 1);
  // publishing asks first while the review is open
  let pub = await A('POST', `/api/docs/${id}/publish`, { approve_rest: true });
  assert.equal(pub.status, 409); assert.equal(pub.body.open_reviews[0].name, 'Fran Fire');
  // the reviewer saves, then sends, their report
  const report = { overall: 'Mostly fine', notes: { ra: { rating: 'careful', text: 'Affects Fire move-ups', wording: 'Fire rule, as agreed with BCFD' }, rc: { rating: 'none' }, zz: { rating: 'minor' } } };
  assert.equal((await F('PUT', `/api/assignments/${asg.body.id}`, { report })).body.status, 'open');
  assert.equal((await F('PUT', `/api/assignments/${asg.body.id}`, { report, submit: true })).body.status, 'submitted');
  assert.equal((await F('PUT', `/api/assignments/${asg.body.id}`, { due_on: '2099-02-01' })).status, 403); // can't change the assignment
  // approvers see the report; editors don't
  assert.equal((await E('GET', `/api/docs/${id}/assignments`)).status, 403);
  const list = (await A('GET', `/api/docs/${id}/assignments`)).body;
  assert.equal(list[0].status, 'submitted'); assert.equal(list[0].report.notes.ra.rating, 'careful'); assert.ok(!list[0].report.notes.zz);
  // amending after sending keeps it submitted
  report.overall = 'Mostly fine; see Fire note';
  assert.equal((await F('PUT', `/api/assignments/${asg.body.id}`, { report })).body.status, 'submitted');
  pub = await A('POST', `/api/docs/${id}/publish`, { approve_rest: true });
  assert.equal(pub.status, 200);
  // after publishing: the review is closed and kept with version 2; the reviewer loses draft access
  assert.equal((await A('GET', `/api/docs/${id}/assignments`)).body.length, 0);
  const h = (await A('GET', `/api/docs/${id}/assignments?version=2`)).body;
  assert.equal(h.length, 1); assert.equal(h[0].report.overall, 'Mostly fine; see Fire note');
  assert.equal((await F('GET', `/api/docs/${id}?view=draft`)).body.view, 'published');
  assert.equal((await F('PUT', `/api/assignments/${asg.body.id}`, { report })).status, 404);
  // an unanswered review: approver confirms and publishes anyway; withdrawing also works
  d = (await E('GET', `/api/docs/${id}`)).body; d.content.secs[0].subs[0].blocks[0].text = 'Newer fire rule';
  await E('PUT', `/api/docs/${id}/draft`, { content: d.content, rev: d.rev });
  const a2 = (await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: ['ra'] })).body;
  assert.equal((await A('DELETE', `/api/assignments/${a2.id}`)).status, 200);
  await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: fid, subs: ['ra'] });
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'review.submit'));
});

test('suggested changes: reviewers propose paragraph wording with a reason; approvers accept, modify or reject', async () => {
  const content = { meta: {}, refs: [], secs: [{ id: 'gs', title: 'Ops', subs: [
    { id: 'gu', title: 'Overtime', by: '', date: '', blocks: [
      { id: 'g1', type: 'p', text: 'Old overtime rule', items: [{ id: 'gi', text: 'Old item', items: [] }] },
      { id: 'g2', type: 'p', text: 'Second rule', items: [] }, { id: 'g3', type: 'p', text: 'Third rule', items: [] }] },
    { id: 'gv', title: 'Other', by: '', date: '', blocks: [{ id: 'g4', type: 'p', text: 'Not assigned', items: [] }] }] }] };
  const id = (await E('POST', '/api/docs', { dept_id: deptId, title: 'Suggestion SOP', type: 'sop', content })).body.id;
  await A('POST', `/api/docs/${id}/publish`, { baseline: true });
  const R = client();
  const rid = (await A('POST', '/api/admin/users', { username: 'sme', name: 'Sam Expert', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${deptId}/members/${rid}`, { role: 'viewer' });
  assert.equal((await R('POST', '/api/login', { username: 'sme', password: 'password123' })).status, 200);
  const asg = (await A('POST', `/api/docs/${id}/assignments`, { reviewer_id: rid, subs: ['gu'] })).body;
  const put = report => R('PUT', `/api/assignments/${asg.id}`, { report });
  // a reason is required; suggestions outside the assigned subsections are dropped
  assert.equal((await put({ notes: { gu: { sugg: [{ block: 'g1', text: 'New rule', why: '' }] } } })).status, 400);
  assert.equal((await put({ notes: { gu: { rating: 'minor', sugg: [
    { block: 'g1', text: 'New overtime rule per CBA 12.3', why: 'Matches the CBA' },
    { block: 'gi', text: 'New item', why: 'Clearer' },
    { block: 'g2', text: 'Second rule, reworded', why: 'Plain language' },
    { block: 'g4', text: 'Sneaky', why: 'Not mine' }] } } })).status, 200);
  let rep = (await A('GET', `/api/docs/${id}/assignments`)).body[0].report;
  const S3 = rep.notes.gu.sugg;
  assert.equal(S3.length, 3); assert.equal(S3[0].base, 'Old overtime rule');
  // only approvers decide
  assert.equal((await E('POST', `/api/assignments/${asg.id}/suggestions/${S3[0].id}`, { action: 'accept' })).status, 403);
  assert.equal((await R('POST', `/api/assignments/${asg.id}/suggestions/${S3[0].id}`, { action: 'accept' })).status, 403);
  // accept, modify, reject
  assert.equal((await A('POST', `/api/assignments/${asg.id}/suggestions/${S3[0].id}`, { action: 'accept' })).status, 200);
  assert.equal((await A('POST', `/api/assignments/${asg.id}/suggestions/${S3[1].id}`, { action: 'modify', text: 'New item, edited' })).status, 200);
  assert.equal((await A('POST', `/api/assignments/${asg.id}/suggestions/${S3[2].id}`, { action: 'reject', reason: 'Wording is set by policy' })).status, 200);
  assert.equal((await A('POST', `/api/assignments/${asg.id}/suggestions/${S3[0].id}`, { action: 'reject' })).status, 409);
  const d = (await A('GET', `/api/docs/${id}`)).body, u = d.content.secs[0].subs[0];
  assert.equal(u.blocks[0].text, 'New overtime rule per CBA 12.3');
  assert.equal(u.blocks[0].items[0].text, 'New item, edited');
  assert.equal(u.blocks[1].text, 'Second rule');
  assert.equal(u.note, 'Matches the CBA'); // the reason fills the subsection's Reason box
  assert.ok(d.review.some(r => r.id === 'gu')); // accepted changes still need sign-off like any change
  // the reviewer sees the outcomes, and can't change decided suggestions
  rep = (await R('GET', `/api/docs/${id}`)).body.assignment.report;
  assert.deepEqual(rep.notes.gu.sugg.map(x => x.decision.status), ['accepted', 'modified', 'rejected']);
  assert.equal(rep.notes.gu.sugg[2].decision.reason, 'Wording is set by policy');
  await put({ notes: { gu: { rating: 'minor', sugg: [] } } });
  assert.equal((await A('GET', `/api/docs/${id}/assignments`)).body[0].report.notes.gu.sugg.length, 3);
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'suggestion.modified'));
});

test('pictures: readers can open a picture only in a part they can read', async () => {
  const id = (await E('POST', '/api/docs', { dept_id: deptId, title: 'Picture SOP', type: 'sop', visibility: 'all', content: { meta: {}, refs: [], secs: [] } })).body.id;
  const up = async n => { const fd = new FormData(); fd.append('file', new Blob([Buffer.from('\x89PNG\r\n\x1a\n' + n)], { type: 'image/png' }), n + '.png'); return (await E('POST', `/api/docs/${id}/files`, null, fd)).body.id; };
  const pub = await up('public'), sec = await up('secret'), unused = await up('unused');
  const content = { meta: {}, refs: [], secs: [{ id: 'ps', title: 'Pics', subs: [
    { id: 'pa', title: 'Open', by: '', date: '', blocks: [{ id: 'pb', type: 'p', text: `See [img:${pub}:m:CAD%20screen:]`, items: [] }] },
    { id: 'pc', title: 'Dept', by: '', date: '', restricted: true, blocks: [{ id: 'pd', type: 'p', text: `[img:${sec}:l::]`, items: [] }] }] }] };
  let d = (await E('GET', `/api/docs/${id}`)).body;
  await E('PUT', `/api/docs/${id}/draft`, { content, rev: d.rev });
  // before publishing: outsiders see nothing
  const X = client();
  const xid = (await A('POST', '/api/admin/users', { username: 'outsider', name: 'Out Sider', password: 'password123' })).body.id;
  assert.equal((await X('POST', '/api/login', { username: 'outsider', password: 'password123' })).status, 200);
  assert.equal((await X('GET', `/api/files/${pub}`)).status, 404);
  await A('POST', `/api/docs/${id}/publish`, { approve_rest: true });
  assert.equal((await X('GET', `/api/files/${pub}`)).status, 200);      // in a part they can read
  assert.equal((await X('GET', `/api/files/${sec}`)).status, 404);      // in a department-only part
  assert.equal((await X('GET', `/api/files/${unused}`)).status, 404);   // not in the document at all
  assert.equal((await E('GET', `/api/files/${sec}`)).status, 200);      // department members can
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'picture.upload'));
});
