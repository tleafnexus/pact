'use strict';
// RM-21 people and access.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-people-'));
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
const A = client(); // site admin
const U = {}; // name -> { id, c }
async function person(username, name, dept, role) {
  const id = (await A('POST', '/api/admin/users', { username, name, password: 'password123' })).body.id;
  const c = client();
  await c('POST', '/api/login', { username, password: 'password123' });
  await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  if (dept) await A('PUT', `/api/admin/depts/${dept}/members/${id}`, { role });
  U[username] = { id, c };
  return U[username];
}
const P = (id, text) => ({ id, type: 'p', text, items: [] });
const sub = (id, title, text, extra) => ({ id, title, by: 'Old Chief', date: '2020-01-01', blocks: [P(id + 'b', text)], ...(extra || {}) });
const content = () => ({ meta: {}, refs: [], secs: [
  { id: 's1', title: 'Trainees', subs: [sub('u1', 'Hiring', 'Hire well.'), sub('u2', 'Phases', 'Train in phases.'), sub('u3', 'Pay', 'Pay grades.', { restricted: true })] },
  { id: 's2', title: 'Trainers', subs: [sub('u4', 'Selection', 'Pick trainers.'), sub('u5', 'QA', 'Check calls.')] }] });
const notes = async u => (await U[u].c('GET', '/api/notifications')).body.items;
let docId, trn, ops;
const get = (c, q = '') => c('GET', `/api/docs/${docId}${q}`);
const subOf = (c, id) => c.secs.flatMap(s => s.subs).find(u => u.id === id);
async function edit(c, fn, q = '') {
  const d = (await get(c, q)).body; fn(d.content);
  return c('PUT', `/api/docs/${docId}/draft${q}`, { content: d.content, rev: d.rev });
}

test('setup: a training guide in its own department, published as the baseline', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'TRN', deptName: 'Training', sample: { title: 'Training Guide', content: content() } });
  trn = (await A('GET', '/api/me')).body.depts[0].id;
  ops = (await A('POST', '/api/admin/depts', { code: 'OPS', name: 'Operations' })).body.id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  await person('tina', 'Tina Trainer', ops, 'viewer'); // a trainer from another department
  await person('mona', 'Mona Manager', trn, 'viewer'); // the training manager, only a viewer in TRN
  await person('otto', 'Otto Outside', ops, 'viewer');
  await person('ella', 'Ella Editor', trn, 'editor');
  await person('dora', 'Dora Director', trn, 'approver');
});

test('RM-21.2: nothing changes until someone is added', async () => {
  assert.equal((await get(U.tina.c)).status, 404, 'a department-only document is closed to outsiders');
  const m = (await get(U.mona.c)).body;
  assert.equal(m.view, 'published'); assert.equal(m.can.edit, false); assert.equal(m.can.approve, false);
  assert.equal((await U.ella.c('GET', `/api/docs/${docId}/people`)).status, 403, 'editors don’t manage people');
  const p = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body;
  assert.deepEqual(p.people, []); assert.equal(p.chain, null);
});

test('RM-21.2: document editors and approvers, on top of department roles', async () => {
  const add = await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'editor', user_id: U.tina.id, note: 'You keep the phases current.' });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'editor', user_id: U.tina.id })).status, 409, 'no duplicates');
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'approver', user_id: U.mona.id })).status, 200);
  const n = await notes('tina');
  assert.match(n[0].title, /Dora Director made you an editor of “Training Guide”/);
  assert.equal(n[0].body, 'You keep the phases current.');
  // the trainer from OPS edits the draft, and sees its department-only part (she was made an editor on purpose)
  const t = (await get(U.tina.c)).body;
  assert.equal(t.view, 'draft'); assert.equal(t.can.edit, true); assert.equal(t.can.approve, false); assert.equal(t.filtered, false);
  assert.equal(subOf(t.content, 'u3').blocks[0].text, 'Pay grades.');
  assert.equal((await edit(U.tina.c, c => { subOf(c, 'u2').blocks[0].text = 'Train in four phases.'; })).status, 200);
  assert.equal((await U.tina.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).status, 403, 'editors can’t publish');
  // she can start a change draft too (RM-10)
  const cd = await U.tina.c('POST', `/api/docs/${docId}/change-drafts`, { title: 'QA wording', subs: ['u5'] });
  assert.equal(cd.status, 200, JSON.stringify(cd.body));
  assert.equal((await edit(U.tina.c, c => { subOf(c, 'u5').blocks[0].text = 'Check ten calls a month.'; }, `?change=${cd.body.id}`)).status, 200);
  // and she sees it in her list of documents
  assert.ok((await U.tina.c('GET', '/api/docs')).body.some(d => d.id === docId && d.can.edit && !d.can.approve));
  // a memo (editors write them)
  assert.equal((await U.tina.c('PUT', `/api/docs/${docId}/memos/mx`, { data: { no: 'Memo 1', title: 'Temp', targets: ['u2b'], date: '2026-12-10', days: 30 } })).status, 200);
  // sending for approval tells the document's approver, not only the department's
  assert.equal((await U.tina.c('POST', `/api/docs/${docId}/submit`, { note: 'Ready' })).status, 200);
  assert.ok((await notes('mona')).some(x => /Tina Trainer sent “Training Guide” for approval/.test(x.title)), 'the document approver hears');
  assert.ok((await notes('dora')).some(x => /sent “Training Guide” for approval/.test(x.title)), 'department approvers still hear');
});

test('RM-21.2: a document approver signs off, asks for reviews, decides, sets the header and publishes', async () => {
  const M = U.mona.c;
  const d = (await get(M)).body;
  assert.equal(d.can.approve, true); assert.equal(d.can.people, true); assert.equal(d.can_header, true); assert.equal(d.can.delete, false);
  assert.equal((await M('POST', `/api/docs/${docId}/review`, { sub_id: 'u2' })).status, 200);
  assert.equal((await M('PUT', `/api/docs/${docId}/header`, { header: { ...d.content.meta, accent: '#123456' } })).status, 200);
  assert.equal((await M('POST', `/api/docs/${docId}/return`, { note: 'One more' })).status, 200);
  assert.ok((await notes('tina')).some(x => /sent “Training Guide” back/.test(x.title)), 'sent back to the document editor');
  const r = await M('POST', `/api/docs/${docId}/assignments`, { reviewer_id: U.otto.id, subs: ['u1'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await M('DELETE', `/api/assignments/${r.body.id}`)).status, 200);
  assert.equal((await M('PUT', `/api/docs/${docId}/settings`, { review_months: 24 })).status, 200);
  const p = await M('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const v = (await get(M, '?view=published')).body;
  assert.equal(subOf(v.content, 'u2').by, 'Mona Manager');
  // a reader's suggested change, decided by the document editor
  const sg = await U.ella.c('POST', `/api/docs/${docId}/suggestions`, { block: 'u1b', text: 'Hire carefully.', why: 'Clearer' });
  assert.equal(sg.status, 200);
  assert.equal((await U.tina.c('POST', `/api/suggestions/${sg.body.id}/decide`, { action: 'accept' })).status, 200);
  // the change draft publishes by the document approver too
  const cds = (await get(M)).body.changes;
  assert.equal((await M('POST', `/api/docs/${docId}/publish?change=${cds[0].id}`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
});

test('RM-21.2: removing a document role takes the access away; it’s all in the activity log', async () => {
  const p = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body;
  assert.equal(p.people.length, 2);
  const t = p.people.find(x => x.username === 'tina');
  assert.equal(t.role, 'role'); assert.equal(t.role_name, 'Editor'); assert.equal(t.dept_role, null, 'not in TRN'); assert.equal(t.added_by, 'Dora Director');
  assert.equal((await U.mona.c('DELETE', `/api/doc-people/${t.id}`)).status, 200);
  assert.equal((await get(U.tina.c)).status, 404);
  assert.match((await notes('tina'))[0].title, /Mona Manager removed your editor on “Training Guide”/);
  const log = (await A('GET', '/api/audit')).body.filter(a => a.action.startsWith('people.')).map(a => a.action);
  assert.deepEqual(log.reverse(), ['people.add', 'people.add', 'people.remove']);
});

test('RM-21.1(6): turning someone off flags their places; handing over clears it', async () => {
  const p0 = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people;
  const m = p0.find(x => x.username === 'mona');
  assert.equal((await A('PUT', `/api/admin/users/${U.mona.id}`, { active: false })).status, 200);
  let m2 = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === m.id);
  assert.equal(m2.flag, 'Their account was turned off'); assert.equal(m2.active, false);
  assert.ok((await notes('dora')).some(x => /Mona Manager’s account was turned off: hand their approver on “Training Guide” to someone else/.test(x.title)));
  assert.equal((await U.dora.c('PUT', `/api/doc-people/${m.id}`, { user_id: U.otto.id })).status, 200);
  m2 = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === m.id);
  assert.equal(m2.flag, null); assert.equal(m2.username, 'otto');
  assert.match((await notes('otto'))[0].title, /taking over/);
  assert.equal((await get(U.otto.c)).body.can.approve, true);
  await A('PUT', `/api/admin/users/${U.mona.id}`, { active: true });
  // leaving the department flags too (a document role still works, but approvers should look)
  await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'editor', user_id: U.ella.id });
  await A('PUT', `/api/admin/depts/${trn}/members/${U.ella.id}`, { role: null });
  const e = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.username === 'ella');
  assert.equal(e.flag, 'They’re no longer in TRN');
  assert.equal((await get(U.ella.c)).body.can.edit, true, 'nothing is taken away silently');
  await A('PUT', `/api/admin/depts/${trn}/members/${U.ella.id}`, { role: 'editor' });
  assert.equal((await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.username === 'ella').flag, null, 'back in the department, the flag clears');
});

/* ---------------- RM-21.3 approval chains ---------------- */
async function sendIn(c, q = '') { assert.equal((await c('POST', `/api/docs/${docId}/submit${q}`, { note: 'please' })).status, 200); }
test('RM-21.3: setting a chain: only approvers, no one twice, and people hear about it', async () => {
  const D = U.dora.c;
  assert.equal((await D('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [U.ella.id] })).status, 400, 'an editor can’t be in the chain');
  assert.equal((await D('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [U.dora.id, U.dora.id] })).status, 400);
  assert.equal((await U.ella.c('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [U.dora.id] })).status, 403);
  // Otto (OPS) was handed Mona's document approver place earlier; the chain is Otto then Dora, in order.
  const r = await D('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [U.otto.id, U.dora.id] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match((await notes('otto'))[0].title, /put you in the approval chain for “Training Guide”: approver 1 of 2, in order/);
  const p = (await D('GET', `/api/docs/${docId}/people`)).body;
  assert.deepEqual(p.chain.steps.map(x => x.name), ['Otto Outside', 'Dora Director']);
});

test('RM-21.3: in order: each approver in turn, then publish; the version keeps the approvals', async () => {
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u4').blocks[0].text = 'Pick trainers with care.'; })).status, 200);
  let d = (await get(U.dora.c)).body;
  assert.equal(d.chain.can_approve, false, 'not sent yet');
  await sendIn(U.ella.c);
  assert.match((await notes('otto'))[0].title, /“Training Guide” is waiting for your approval/);
  assert.ok(!(await notes('dora')).some(x => x.kind === 'chain.turn'), 'Dora isn’t asked until it’s her turn');
  d = (await get(U.dora.c)).body;
  assert.equal(d.chain.can_approve, false); assert.match(d.chain.why_not, /isn’t your turn/);
  const early = await U.dora.c('POST', `/api/docs/${docId}/approve`, {});
  assert.equal(early.status, 409); assert.match(early.body.error, /isn’t your turn/);
  const pub0 = await U.dora.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true });
  assert.equal(pub0.status, 409); assert.match(pub0.body.error, /Still waiting for approval from Otto Outside, Dora Director/);
  assert.equal((await U.otto.c('POST', `/api/docs/${docId}/approve`, { note: 'Fine by me' })).status, 200);
  assert.equal((await U.otto.c('POST', `/api/docs/${docId}/approve`, {})).status, 409, 'once is enough');
  assert.match((await notes('dora'))[0].title, /It’s your turn to approve “Training Guide”/);
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/approve`, {})).status, 200);
  assert.ok((await notes('ella')).some(x => /All 2 approvals are in for “Training Guide”: it’s ready to publish/.test(x.title)), 'the editor who sent it hears');
  d = (await get(U.dora.c)).body;
  assert.equal(d.chain.done, true); assert.deepEqual(d.chain.steps.map(x => x.approval && x.approval.name), ['Otto Outside', 'Dora Director']);
  const pub = await U.dora.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  const v = (await U.dora.c('GET', `/api/docs/${docId}/versions`)).body[0];
  assert.deepEqual(v.approvals.map(a => [a.step, a.name, a.note]), [[0, 'Otto Outside', 'Fine by me'], [1, 'Dora Director', null]]);
  assert.ok((await A('GET', '/api/audit')).body.filter(a => a.action === 'chain.approve').length === 2);
});

test('RM-21.3: sending back clears approvals; changed text needs them again; any order works too', async () => {
  await U.dora.c('PUT', `/api/docs/${docId}/chain`, { mode: 'any', steps: [U.otto.id, U.dora.id] });
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u1').blocks[0].text = 'Hire well and early.'; })).status, 200);
  await sendIn(U.ella.c);
  assert.ok((await notes('dora'))[0].kind === 'chain.turn' && (await notes('otto'))[0].kind === 'chain.turn', 'in any order, everyone is asked at once');
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/approve`, {})).status, 200, 'Dora can go first');
  assert.equal((await U.otto.c('POST', `/api/docs/${docId}/return`, { note: 'fix 1.1' })).status, 200, 'any approver can send it back');
  let d = (await get(U.dora.c)).body;
  assert.equal(d.chain.steps.filter(x => x.approval).length, 0, 'cleared');
  // an approval given before the text changed doesn't count
  await sendIn(U.ella.c);
  await U.dora.c('POST', `/api/docs/${docId}/approve`, {});
  await db('docs').where({ id: docId }).update({ draft: JSON.stringify({ ...(JSON.parse((await db('docs').where({ id: docId }).first()).draft)), refs: [{ key: 'X', text: 'changed underneath' }] }) });
  d = (await get(U.dora.c)).body;
  assert.equal(d.chain.steps.filter(x => x.approval).length, 0, 'the text changed after the approval, so it’s void');
  await U.dora.c('POST', `/api/docs/${docId}/approve`, {}); await U.otto.c('POST', `/api/docs/${docId}/approve`, {});
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
});

test('RM-21.3: change drafts need the chain too', async () => {
  const cd = (await U.ella.c('POST', `/api/docs/${docId}/change-drafts`, { title: 'Selection tweak', subs: ['u4'] })).body.id;
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u4').blocks[0].text = 'Pick trainers with great care.'; }, `?change=${cd}`)).status, 200);
  await sendIn(U.ella.c, `?change=${cd}`);
  assert.match((await notes('otto'))[0].title, /the change “Selection tweak” to “Training Guide” is waiting for your approval/i);
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/publish?change=${cd}`, { approve_rest: true, ignore_open_reviews: true })).status, 409);
  await U.otto.c('POST', `/api/docs/${docId}/approve?change=${cd}`, {}); await U.dora.c('POST', `/api/docs/${docId}/approve?change=${cd}`, {});
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/publish?change=${cd}`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
  assert.equal((await U.dora.c('GET', `/api/docs/${docId}/versions`)).body[0].approvals.length, 2);
  // no chain: back to how it was
  await U.dora.c('PUT', `/api/docs/${docId}/chain`, { steps: [] });
  assert.equal((await get(U.dora.c)).body.chain, null);
});

/* ---------------- RM-21.9 delegation ---------------- */
const dayPlus = n => { const t = new Date(); t.setDate(t.getDate() + n); const p = x => String(x).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; };
let dlg;
test('RM-21.9: the rules for setting up a delegation', async () => {
  await person('pat', 'Pat Lee', trn, 'viewer');
  await person('pete', 'Pete Peer', trn, 'approver');
  const D = U.dora.c, base = { scope: 'dept', dept_id: trn, starts_on: dayPlus(0), ends_on: dayPlus(7) };
  assert.match((await D('POST', '/api/delegations', { ...base, delegate_id: U.otto.id })).body.error, /must be a member of the department/);
  assert.equal((await D('POST', '/api/delegations', { ...base, delegate_id: U.dora.id })).status, 400);
  assert.match((await D('POST', '/api/delegations', { ...base, delegate_id: U.pat.id, starts_on: dayPlus(-1) })).body.error, /can’t start in the past/);
  assert.match((await U.ella.c('POST', '/api/delegations', { ...base, delegate_id: U.pat.id })).body.error, /isn’t an approver in that department/);
  assert.equal((await U.pete.c('POST', '/api/delegations', { ...base, approver_id: U.dora.id, delegate_id: U.pat.id })).status, 403, 'only the approver or an admin');
  const r = await D('POST', '/api/delegations', { ...base, delegate_id: U.pat.id, note: 'At the conference' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); dlg = r.body.id;
  const pn = await notes('pat');
  assert.ok(pn.some(x => /Pat Lee will approve for Dora Director from .* to /.test(x.title)), 'set-up notice');
  assert.ok(pn.some(x => /Pat Lee is now approving for Dora Director/.test(x.title)), 'it starts today, so the start notice too');
  // no passing it on: Pat's delegated rights don't count as his own
  assert.match((await U.pat.c('POST', '/api/delegations', { ...base, delegate_id: U.ella.id })).body.error, /isn’t an approver in that department/);
  const mine = (await U.pat.c('GET', '/api/delegations')).body;
  assert.equal(mine[0].status, 'running'); assert.equal(mine[0].approver, 'Dora Director'); assert.equal(mine[0].dept_code, 'TRN');
  assert.ok((await D('GET', `/api/docs/${docId}/people`)).body.delegations.some(x => x.delegate === 'Pat Lee'), 'shown on the People panel');
});

test('RM-21.9: the delegate signs off and publishes; both names are recorded everywhere', async () => {
  const P = U.pat.c;
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u5').blocks[0].text = 'Check twelve calls a month.'; })).status, 200);
  let d = (await get(P)).body;
  assert.equal(d.can.approve, true); assert.equal(d.can.people, false, 'delegates approve; they don’t manage people');
  assert.equal(d.can_header, false); assert.equal(d.can.settings, false);
  assert.equal((await P('PUT', `/api/docs/${docId}/header`, { header: { ...d.content.meta, accent: '#000000' } })).status, 403, 'the header stays with the document’s own approvers');
  assert.equal((await P('PUT', `/api/docs/${docId}/settings`, { title: 'Renamed' })).status, 403);
  assert.equal((await P('PUT', `/api/docs/${docId}/chain`, { steps: [] })).status, 403);
  assert.equal((await P('POST', `/api/docs/${docId}/review`, { sub_id: 'u5' })).status, 200);
  d = (await get(P)).body;
  assert.equal(d.review.find(x => x.id === 'u5').approved_by, 'Pat Lee for Dora Director');
  const pub = await P('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true, note: 'While Dora is away' });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  const v = (await P('GET', `/api/docs/${docId}/versions`)).body[0];
  assert.equal(v.published_by, 'Pat Lee for Dora Director (delegated)');
  const pv = (await get(P, '?view=published')).body;
  assert.equal(subOf(pv.content, 'u5').by, 'Pat Lee for Dora Director', 'the approval stamp, which the summary of changes shows');
  assert.equal(pv.versionInfo.published_by, 'Pat Lee for Dora Director (delegated)');
  const log = (await A('GET', '/api/audit')).body.find(a => a.action === 'doc.publish');
  assert.equal(log.user_name, 'Pat Lee'); assert.match(log.detail, /"for":"Dora Director","for_id":\d+,"delegated":true/);
});

test('RM-21.9: a delegate takes the approver’s place in a chain, but not a second place', async () => {
  await U.dora.c('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [U.pete.id, U.dora.id] });
  const r2 = await U.dora.c('POST', '/api/delegations', { scope: 'dept', dept_id: trn, starts_on: dayPlus(0), ends_on: dayPlus(3), delegate_id: U.pete.id });
  assert.equal(r2.status, 200);
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u4').blocks[0].text = 'Pick trainers wisely.'; })).status, 200);
  await sendIn(U.ella.c);
  assert.ok((await notes('pat')).some(x => x.kind === 'draft.submitted' || x.kind === 'chain.turn') === false, 'not Pat’s turn yet: Pete is first');
  assert.equal((await U.pete.c('POST', `/api/docs/${docId}/approve`, {})).status, 200, 'Pete approves his own place');
  assert.ok((await notes('pat')).some(x => /It’s your turn to approve “Training Guide”/.test(x.title)), 'Dora’s delegate hears it’s her turn');
  const twice = await U.pete.c('POST', `/api/docs/${docId}/approve`, {});
  assert.equal(twice.status, 409); assert.match(twice.body.error, /already hold a place in this approval chain/);
  const d = (await get(U.pat.c)).body;
  assert.equal(d.chain.can_approve, true); assert.equal(d.chain.acting_for, 'Dora Director');
  assert.equal((await U.pat.c('POST', `/api/docs/${docId}/approve`, {})).status, 200);
  assert.equal((await U.pat.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
  const v = (await U.dora.c('GET', `/api/docs/${docId}/versions`)).body[0];
  assert.deepEqual(v.approvals.map(a => [a.name, a.for_name]), [['Pete Peer', null], ['Pat Lee', 'Dora Director']]);
  // the approver can still act herself during the period
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u4').blocks[0].text = 'Pick trainers very wisely.'; })).status, 200);
  await sendIn(U.ella.c);
  await U.pete.c('POST', `/api/docs/${docId}/approve`, {});
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/approve`, {})).status, 200);
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
  await U.dora.c('PUT', `/api/docs/${docId}/chain`, { steps: [] });
});

test('RM-21.9: ending early: notices, a summary for the approver, and the rights stop', async () => {
  assert.equal((await U.pete.c('PUT', `/api/delegations/${dlg}`, { end: true })).status, 403);
  assert.equal((await A('PUT', `/api/delegations/${dlg}`, { end: true })).status, 200, 'an admin can end it');
  assert.ok((await notes('pat')).some(x => /Pat Lee is no longer approving for Dora Director \(ended early\)/.test(x.title)));
  const sum = (await notes('dora')).find(x => x.kind === 'delegation.summary' && /Pat Lee acted for you/.test(x.title));
  assert.ok(sum, 'summary sent');
  assert.match(sum.title, /acted for you 4 times/); // sign-off, publish, chain approval, publish
  assert.match(sum.body, /signed off a subsection of “Training Guide”/);
  assert.equal((await get(U.pat.c)).body.can.approve, false);
  // an admin can set one up for an approver who is out unexpectedly, for chosen documents
  const r = await A('POST', '/api/delegations', { approver_id: U.dora.id, scope: 'docs', doc_ids: [docId], delegate_id: U.pat.id, starts_on: dayPlus(1), ends_on: dayPlus(2) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await get(U.pat.c)).body.can.approve, false, 'it starts tomorrow');
  assert.ok((await notes('dora')).some(x => /set up by Ada Admin/.test(x.title)));
  assert.equal((await U.dora.c('PUT', `/api/delegations/${r.body.id}`, { end: true })).status, 200);
  assert.ok((await notes('pat')).some(x => /was cancelled before it started/.test(x.title)));
});

/* ---------------- RM-21.4 sharing ---------------- */
test('RM-21.4: sharing a department-only document read-only, whole or in parts, with an end date', async () => {
  await person('sam', 'Sam Sheriff', ops, 'viewer');
  await person('uma', 'Uma Union', null, null);
  const D = U.dora.c;
  assert.equal((await get(U.sam.c)).status, 404);
  // the whole document, without its department-only parts
  const s1 = await D('POST', `/api/docs/${docId}/people`, { role: 'reader', user_id: U.sam.id, ends_on: dayPlus(30) });
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.match((await notes('sam'))[0].title, /made you a reader with read-only access to the whole document of “Training Guide” until/);
  let d = (await get(U.sam.c)).body;
  assert.equal(d.view, 'published'); assert.equal(d.can.edit, false); assert.equal(d.can.readDraft, false); assert.equal(d.shared, 'whole');
  assert.equal(d.filtered, true); assert.equal(subOf(d.content, 'u3').placeholder, true, 'department-only parts stay hidden');
  assert.equal(subOf(d.content, 'u1').blocks[0].text.length > 0, true);
  assert.equal((await get(U.sam.c, '?view=draft')).body.view, 'published', 'no drafts');
  assert.equal((await U.sam.c('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: 1 })).status, 403);
  assert.ok((await U.sam.c('GET', '/api/docs')).body.some(x => x.id === docId), 'it’s in their document list');
  // ... and with them, once the approver ticks it
  assert.equal((await D('PUT', `/api/doc-people/${s1.body.id}`, { restricted: true })).status, 200);
  d = (await get(U.sam.c)).body;
  assert.equal(d.filtered, false); assert.equal(subOf(d.content, 'u3').blocks[0].text, 'Pay grades.');
  // chosen subsections only (here a department-only one, which is shown because it was chosen)
  const s2 = await D('POST', `/api/docs/${docId}/people`, { role: 'reader', user_id: U.uma.id, subs: ['u3', 'u4'] });
  assert.equal(s2.status, 200);
  d = (await get(U.uma.c)).body;
  assert.equal(d.shared, 'parts'); assert.equal(d.filtered, true);
  assert.equal(subOf(d.content, 'u3').blocks[0].text, 'Pay grades.');
  assert.equal(subOf(d.content, 'u4').placeholder, undefined);
  assert.equal(subOf(d.content, 'u1').placeholder, true); assert.equal(subOf(d.content, 'u5').placeholder, true);
  const vs = (await U.uma.c('GET', `/api/docs/${docId}/versions`)).body;
  assert.ok(vs.length && vs.every(v => v.signed === null && v.note === undefined), 'history, without notes or signed copies');
  const ch = (await U.uma.c('GET', `/api/docs/${docId}/changes?since=1`));
  assert.equal(ch.status, 200);
  assert.ok(!JSON.stringify(ch.body).includes('Hire well') && JSON.stringify(ch.body).includes('Pay grades'), 'compare only shows their parts');
  // it lapses after the end date
  await db('doc_people').where({ id: s2.body.id }).update({ ends_on: dayPlus(-1) });
  assert.equal((await get(U.uma.c)).status, 404);
  assert.equal((await D('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === s2.body.id).lapsed, true);
  // a reminder before it ends
  await db('doc_people').where({ id: s1.body.id }).update({ ends_on: dayPlus(3) });
  await require('../server/index.js').peopleTick();
  assert.match((await notes('sam'))[0].title, /Your read-only access to “Training Guide” ends/);
  // removing it at any time
  assert.equal((await D('DELETE', `/api/doc-people/${s1.body.id}`)).status, 200);
  assert.equal((await get(U.sam.c)).status, 404);
  const log = (await A('GET', '/api/audit')).body.filter(a => a.action.startsWith('people.') && /sam|uma/.test(a.detail)).map(a => a.action);
  assert.deepEqual(log.reverse(), ['people.add', 'people.change', 'people.add', 'people.remove']);
});

/* ---------------- RM-21.5 subject-matter experts ---------------- */
const monthsPlus = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCMonth(t.getUTCMonth() + n); const x = t.toISOString().slice(0, 10); return x < dayPlus(0) ? dayPlus(0) : x; }; // never in the past
let kx;
test('RM-21.5: making someone the subject-matter expert for chosen parts, with a cycle', async () => {
  await person('keith', 'Keith QA', trn, 'editor');
  const D = U.dora.c;
  assert.match((await D('POST', `/api/docs/${docId}/people`, { role: 'expert', user_id: U.keith.id })).body.error, /Choose the sections or subsections/);
  const r = await D('POST', `/api/docs/${docId}/people`, { role: 'expert', user_id: U.keith.id, subs: ['u4', 'u5'], cycle_months: 6, note: 'QA, and working with BCSO, BCFR and AAS' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); kx = r.body.id;
  assert.match((await notes('keith'))[0].title, /made you the subject-matter expert for 2 subsections of “Training Guide”/);
  const k = (await D('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === kx);
  assert.deepEqual(k.labels, ['2.1', '2.2']); assert.equal(k.cycle, 6);
  assert.equal(k.next_due, monthsPlus(k.last_reviewed, 6), 'first review a cycle after the parts were last reviewed');
  assert.equal(k.overdue, false);
  // the document's cycle by default
  const r2 = await D('POST', `/api/docs/${docId}/people`, { role: 'expert', user_id: U.sam.id, subs: ['u3'] });
  assert.equal(r2.status, 200);
  const sm = (await D('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === r2.body.id);
  assert.equal(sm.cycle, 24, 'the document’s cycle (set to 2 years earlier)');
  // an expert from outside the department can read the published text, including their department-only part
  const d = (await get(U.sam.c)).body;
  assert.equal(d.view, 'published'); assert.equal(subOf(d.content, 'u3').blocks[0].text, 'Pay grades.');
  // changing the cycle moves the next review; handing over keeps it
  assert.equal((await D('PUT', `/api/doc-people/${r2.body.id}`, { cycle_months: 12 })).status, 200);
  const sm2 = (await D('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === r2.body.id);
  assert.equal(sm2.next_due, monthsPlus(sm2.last_reviewed, 12));
  assert.equal((await D('PUT', `/api/doc-people/${r2.body.id}`, { user_id: U.pete.id })).status, 200);
  const pp = (await D('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === r2.body.id);
  assert.equal(pp.username, 'pete'); assert.equal(pp.next_due, sm2.next_due);
  // ending it
  assert.equal((await D('DELETE', `/api/doc-people/${r2.body.id}`)).status, 200);
  assert.match((await notes('pete'))[0].title, /removed your subject-matter expert on “Training Guide”/);
});

/* ---------------- RM-21.6 expert reviews ---------------- */
const { peopleTick } = require('../server/index.js');
test('RM-21.6: a due expert review opens on the published text; the expert reports back', async () => {
  assert.equal((await U.dora.c('PUT', `/api/doc-people/${kx}`, { next_due: dayPlus(0) })).status, 200);
  await peopleTick();
  const n = (await notes('keith'))[0];
  assert.match(n.title, /Your regular review of 2\.1, 2\.2 in “Training Guide” is open: report back by/);
  assert.equal(n.link, `#doc-${docId}-expert`);
  await peopleTick();
  assert.equal((await db('assignments').whereNotNull('expert_id')).length, 1, 'only one at a time');
  const mine = (await U.keith.c('GET', '/api/assignments/mine')).body;
  assert.equal(mine.length, 1); assert.ok(mine[0].expert_id);
  // Keith is an editor: his default view is the draft, but the review is of the published text
  assert.equal((await get(U.keith.c)).body.assignment, null);
  const d = (await get(U.keith.c, '?view=published')).body;
  assert.equal(d.assignment.expert, true); assert.deepEqual(d.assignment.subs, ['u4', 'u5']); assert.ok(d.assignment.on_version);
  // a draft publish in the meantime doesn't close it, or wait for it
  assert.equal((await edit(U.ella.c, c => { subOf(c, 'u1').blocks[0].text = 'Hire well, train well.'; })).status, 200);
  assert.equal((await U.dora.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).status, 200, 'not held up by the open expert review');
  assert.equal((await db('assignments').whereNotNull('expert_id').first()).status, 'open');
  // the report, with a suggested change to the published wording
  const a = d.assignment;
  const r = await U.keith.c('PUT', `/api/assignments/${a.id}`, { submit: true, report: { overall: 'Mostly current.', notes: { u5: { rating: 'minor', text: 'QA counts changed', sugg: [{ block: 'u5b', text: 'Check fifteen calls a month.', why: 'New QA standard' }] } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok((await notes('dora')).some(x => /Keith QA sent their review report on “Training Guide” with 1 suggested change/.test(x.title)), 'approvers hear');
  const k = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.id === kx);
  assert.equal(k.last_reviewed, dayPlus(0)); assert.equal(k.next_due, monthsPlus(dayPlus(0), 6));
  // the approver sees it with the reviews, and can accept the suggestion into the draft
  const L = (await U.dora.c('GET', `/api/docs/${docId}/assignments`)).body;
  const ea = L.find(x => x.expert);
  assert.ok(ea && ea.on_version);
  const sg = ea.report.notes.u5.sugg[0];
  assert.equal((await U.dora.c('POST', `/api/assignments/${ea.id}/suggestions/${sg.id}`, { action: 'accept' })).status, 200);
  assert.equal(subOf((await get(U.dora.c)).body.content, 'u5').blocks[0].text, 'Check fifteen calls a month.');
});

test('RM-21.6: “Reviewed: no changes needed”, and the approver hears when the whole document is reviewed', async () => {
  // a one-time review can't be answered that way
  const once = await U.dora.c('POST', `/api/docs/${docId}/assignments`, { reviewer_id: U.pat.id, subs: ['u1'] });
  assert.equal((await U.pat.c('PUT', `/api/assignments/${once.body.id}`, { no_changes: true })).status, 400);
  await U.dora.c('DELETE', `/api/assignments/${once.body.id}`);
  // cover the rest of the document with an expert, due now
  const r = await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'expert', user_id: U.pat.id, subs: ['u1', 'u2', 'u3'], next_due: dayPlus(0) });
  assert.equal(r.status, 200);
  await peopleTick();
  const a = (await get(U.pat.c, '?view=published')).body.assignment;
  assert.ok(a && a.expert);
  assert.equal((await U.pat.c('PUT', `/api/assignments/${a.id}`, { no_changes: true })).status, 200);
  assert.equal((await U.pat.c('PUT', `/api/assignments/${a.id}`, { no_changes: true })).status, 404, 'closed');
  assert.ok((await notes('dora')).some(x => /Pat Lee reviewed 3 subsections of “Training Guide”: no changes needed/.test(x.title)));
  assert.ok((await notes('dora')).some(x => x.kind === 'doc.review_ready' && /Every subsection of “Training Guide” has been reviewed since .*: it’s ready to be marked as fully reviewed/.test(x.title)));
  const rows = await db('sub_reviews').where({ doc_id: docId, no_changes: true });
  assert.deepEqual(rows.map(x => x.sub).sort(), ['u1', 'u2', 'u3']);
  const log = (await A('GET', '/api/audit')).body.map(x => x.action);
  assert.ok(log.includes('expert.review.open') && log.includes('expert.review.report') && log.includes('expert.review.no_changes'));
});

/* ---------------- RM-21.7 expert coverage ---------------- */
test('RM-21.7: each subsection shows its expert and last review; one list per department, with the gaps', async () => {
  const d = (await get(U.ella.c)).body;
  assert.deepEqual(d.coverage.u5.experts, ['Keith QA']); assert.equal(d.coverage.u5.reviewed, dayPlus(0));
  assert.deepEqual(d.coverage.u1.experts, ['Pat Lee']);
  assert.equal((await get(U.sam.c)).body.coverage, undefined, 'not for readers');
  const c = (await U.ella.c('GET', `/api/depts/${trn}/coverage`)).body;
  assert.equal(c.experts.length, 2);
  const k = c.experts.find(x => x.expert === 'Keith QA');
  assert.deepEqual(k.labels, ['2.1', '2.2']); assert.equal(k.cycle, 6); assert.equal(k.overdue, false);
  assert.equal(c.uncovered.length, 0, 'everything is covered');
  // take Pat off 1.3: it shows as a gap; an overdue review shows as overdue
  const pid = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.role === 'expert' && x.username === 'pat').id;
  await U.dora.c('PUT', `/api/doc-people/${pid}`, { subs: ['u1', 'u2'], next_due: dayPlus(0) });
  await peopleTick();
  await db('assignments').whereNotNull('expert_id').where({ status: 'open' }).update({ due_on: dayPlus(-1) });
  const c2 = (await U.ella.c('GET', `/api/depts/${trn}/coverage`)).body;
  assert.deepEqual(c2.uncovered[0].parts.map(x => x.label), ['1.3']);
  assert.equal(c2.experts.find(x => x.expert === 'Pat Lee').overdue, true);
  assert.equal((await U.sam.c('GET', `/api/depts/${trn}/coverage`)).status, 403);
});

/* ---------------- RM-21.8 managing many departments ---------------- */
let gid;
test('RM-21.8: PACT groups hold a department role or a document role for all their members', async () => {
  await person('nick', 'Nick Night', ops, 'admin'); // an OPS admin
  assert.equal((await U.nick.c('POST', '/api/groups', { name: 'Shift supervisors', dept_id: trn })).status, 403, 'not his department');
  assert.equal((await U.nick.c('POST', '/api/groups', { name: 'Site-wide' })).status, 403, 'site-wide groups are for site admins');
  const g = await A('POST', '/api/groups', { name: 'Shift supervisors', dept_id: trn, ad_group: 'CN=Dispatch Shift Supervisors,OU=Groups' });
  assert.equal(g.status, 200); gid = g.body.id;
  const up = await A('PUT', `/api/groups/${gid}`, { add: [U.sam.id, U.uma.id] });
  assert.equal(up.status, 200); assert.equal(up.body.members.length, 2);
  assert.match((await notes('uma'))[0].title, /added you to the PACT group “Shift supervisors”/);
  assert.equal((await A('PUT', `/api/groups/${gid}/roles/${trn}`, { role: 'admin' })).status, 200, 'RM-23.7: a group can hold any role');
  assert.equal((await U.nick.c('PUT', `/api/groups/${gid}/roles/${trn}`, { role: 'editor' })).status, 403);
  assert.equal((await A('PUT', `/api/groups/${gid}/roles/${trn}`, { role: 'editor' })).status, 200);
  assert.match((await notes('sam'))[0].title, /As a member of “Shift supervisors”, you’re now an editor in TRN/);
  let d = (await get(U.sam.c)).body;
  assert.equal(d.view, 'draft'); assert.equal(d.can.edit, true); assert.equal(d.can.approve, false);
  // a document role for the group
  assert.equal((await U.dora.c('GET', `/api/groups?doc=${docId}`)).body[0].name, 'Shift supervisors');
  const dr = await U.dora.c('POST', `/api/docs/${docId}/people`, { role: 'approver', group_id: gid });
  assert.equal(dr.status, 200, JSON.stringify(dr.body));
  assert.ok((await notes('uma')).some(x => /made you an approver of “Training Guide”/.test(x.title)), 'every member hears');
  assert.equal((await get(U.uma.c)).body.can.approve, true);
  const p = (await U.dora.c('GET', `/api/docs/${docId}/people`)).body.people.find(x => x.group_id === gid);
  assert.equal(p.name, 'Shift supervisors'); assert.equal(p.group_size, 2);
  // leaving the group takes it away
  await A('PUT', `/api/groups/${gid}`, { remove: [U.uma.id] });
  assert.equal((await get(U.uma.c)).status, 404);
  await U.dora.c('DELETE', `/api/doc-people/${p.id}`);
});

test('RM-21.8: who has access, by person and by document, and the CSV for audits', async () => {
  assert.equal((await U.ella.c('GET', `/api/admin/access?user=${U.sam.id}`)).status, 403);
  const s = (await A('GET', `/api/admin/access?user=${U.sam.id}`)).body;
  assert.deepEqual(s.depts.map(d => [d.dept, d.role, d.via]).sort(), [['OPS', 'Viewer', 'direct'], ['TRN', 'Editor', 'group “Shift supervisors”']]);
  assert.deepEqual(s.groups.map(g => g.name), ['Shift supervisors']);
  // Nick (OPS admin) sees only OPS facts
  const n = (await U.nick.c('GET', `/api/admin/access?user=${U.sam.id}`)).body;
  assert.deepEqual(n.depts.map(d => d.dept), ['OPS']);
  assert.equal((await U.nick.c('GET', `/api/admin/access?doc=${docId}`)).status, 403);
  const d = (await A('GET', `/api/admin/access?doc=${docId}`)).body;
  const by = Object.fromEntries(d.people.map(x => [x.username, x]));
  assert.equal(by.dora.level, 'approve'); assert.ok(by.dora.why.includes('TRN Approver'));
  assert.ok(by.keith.why.some(w => /subject-matter expert of this document \(2 subsections\)/.test(w)));
  assert.deepEqual(by.dora.perms.find(p => p.perm === 'approve').from, ['Approver'], 'RM-23.6: each permission and what gives it');
  assert.ok(by.sam.perms.find(p => p.perm === 'edit').from[0].includes('through group “Shift supervisors”'));
  assert.ok(by.sam.why.some(w => /through group “Shift supervisors”/.test(w))); assert.equal(by.sam.level, 'edit');
  assert.equal(by.otto.level, 'approve'); assert.ok(by.otto.why.includes('Approver of this document'));
  assert.equal(by.uma, undefined, 'her share lapsed and she left the group');
  const csv = await fetch(`${base}/api/admin/access.csv?dept=${trn}`, { headers: { cookie: (await (async () => { const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-PACT': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'longenough1' }) }); return r.headers.get('set-cookie').split(';')[0]; })()) } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const text = await csv.text();
  assert.match(text, /^\ufeff?Person,Last name,First name,Username,Email,Account,Department,Document,Access/);
  assert.match(text, /Keith QA,QA,Keith,keith,,active,TRN,Training Guide,subject-matter expert,2 subsections,direct/);
  assert.match(text, /Sam Sheriff,Sheriff,Sam,sam,,active,TRN,,Editor,,group “Shift supervisors”/);
  assert.ok(!/OPS/.test(text.split('\n').filter(l => l.startsWith('Sam')).join('')), 'only TRN rows');
  assert.ok((await A('GET', '/api/audit')).body.some(a => a.action === 'access.export'));
});

test('RM-21.8: bulk adding people to a department, and bulk role changes', async () => {
  await A('PUT', `/api/admin/users/${U.pete.id}`, { email: 'pete@county.gov' });
  const text = 'name,email,role\n"Nora New",nora@county.gov,editor\nPete Peer,PETE@county.gov,\nBad Email,not-an-email\n=Evil Doer,evil@county.gov,';
  const pv = await A('POST', `/api/admin/depts/${ops}/bulk`, { text, role: 'viewer', preview: true });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.deepEqual(pv.body.results.map(r => r.status), ['new', 'added', 'error', 'new']);
  assert.equal(pv.body.results[0].username, 'nora'); assert.equal(pv.body.results[0].role, 'Editor');
  assert.equal(await db('users').where({ username: 'nora' }).first(), undefined, 'a preview changes nothing');
  const go = (await A('POST', `/api/admin/depts/${ops}/bulk`, { text, role: 'viewer' })).body.results;
  assert.equal(go[0].status, 'created'); assert.ok(go[0].temp_password.length >= 10);
  const nora = await db('users').where({ username: 'nora' }).first();
  assert.equal(nora.must_change, 1);
  assert.equal((await db('memberships').where({ user_id: nora.id, dept_id: ops }).first()).role, 'editor');
  assert.equal((await db('memberships').where({ user_id: U.pete.id, dept_id: ops }).first()).role, 'viewer', 'matched by email, any case');
  assert.equal((await A('POST', `/api/admin/depts/${ops}/bulk`, { text: 'Pete Peer, pete@county.gov' })).body.results[0].status, 'already');
  // a department admin can add people who already have accounts, not create new ones
  const nk = (await U.nick.c('POST', `/api/admin/depts/${ops}/bulk`, { text: 'Zed Zero, zed@county.gov\nDora Director <dora@x.gov>' })).body.results;
  assert.equal(nk[0].status, 'error'); assert.match(nk[0].message, /site admin creates new accounts/);
  // bulk role change
  const evil = await db('users').where({ email: 'evil@county.gov' }).first();
  const b = await U.nick.c('POST', `/api/admin/depts/${ops}/members/bulk`, { user_ids: [nora.id, U.pete.id, evil.id], role: 'approver' });
  assert.equal(b.status, 200); assert.equal(b.body.changed, 3);
  assert.equal((await db('memberships').where({ user_id: U.pete.id, dept_id: ops }).first()).role, 'approver');
  assert.match((await notes('pete'))[0].title, /Your role in OPS is now approver/);
  assert.equal((await U.nick.c('POST', `/api/admin/depts/${trn}/members/bulk`, { user_ids: [nora.id], role: 'viewer' })).status, 403);
  // a formula in a name can't run in a spreadsheet
  const csv = await (await fetch(`${base}/api/admin/access.csv?dept=${ops}`, { headers: { cookie: (await (async () => { const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-PACT': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'longenough1' }) }); return r.headers.get('set-cookie').split(';')[0]; })()) } })).text();
  assert.match(csv, /"'=Evil",/);
});
