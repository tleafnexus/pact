'use strict';
// Sending one Section of the full draft for approval: locked while it waits, then published on its
// own, approved into the full draft, sent back, or taken back.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-sections-'));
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
const A = client(), E = client();
const sub = (id, title, text) => ({ id, title, by: '', date: '', blocks: [{ id: 'b' + id, type: 'p', text, items: [] }] });
const content = () => ({ meta: {}, refs: [], secs: [
  { id: 's1', title: 'General', subs: [sub('u1', 'Purpose', 'Why we answer.'), sub('u2', 'Scope', 'Everyone.')] },
  { id: 's2', title: 'Procedures', subs: [sub('u3', 'Calls', 'Answer fast.'), sub('u4', 'Radio', 'Use TAC 2.')] }] });
const edit = async (fn) => { const d = (await E('GET', `/api/docs/${doc}`)).body; fn(d.content); return E('PUT', `/api/docs/${doc}/draft`, { content: d.content, rev: d.rev }); };
const text = (c, id) => c.secs.flatMap(s => s.subs).find(u => u.id === id).blocks[0].text;
let doc;

test('a Section goes for approval on its own, locked in the full draft until decided', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const ecc = (await A('GET', '/api/me')).body.depts[0].id;
  const eid = (await A('POST', '/api/admin/users', { username: 'ed', first_name: 'Ed', last_name: 'Editor', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${ecc}/members/${eid}`, { role: 'editor' });
  await E('POST', '/api/login', { username: 'ed', password: 'password123' });
  doc = (await A('POST', '/api/docs', { dept_id: ecc, title: 'Call SOP', type: 'sop', content: content() })).body.id;
  assert.equal((await E('POST', `/api/docs/${doc}/sections/s2/send`, {})).status, 409, 'not before the first version');
  await A('POST', `/api/docs/${doc}/publish`, { approve_rest: true });

  assert.equal((await E('POST', `/api/docs/${doc}/sections/s2/send`, {})).status, 400, 'nothing changed yet');
  await edit(c => { c.secs[1].subs[0].blocks[0].text = 'Answer within 15 seconds.'; c.secs[1].subs.push(sub('u5', 'Hold', 'Never leave a caller on hold.')); c.secs[0].subs[0].blocks[0].text = 'Why we answer, rewritten.'; });
  const r = await E('POST', `/api/docs/${doc}/sections/s2/send`, { note: 'Procedures are done.' });
  assert.equal(r.status, 200); assert.equal(r.body.title, 'Section II: Procedures'); assert.equal(r.body.subs, 2, 'the changed one and the new one, not the unchanged Radio');
  const cid = r.body.id;
  let d = (await E('GET', `/api/docs/${doc}`)).body;
  const ch = d.changes.find(x => x.id === cid);
  assert.deepEqual([ch.state, ch.from_full, ch.sec_id, ch.subs], ['submitted', true, 's2', ['u3', 'u5']]);

  // locked in the full draft; the rest stays editable
  assert.equal((await edit(c => { c.secs[1].subs[0].blocks[0].text = 'sneaky'; })).status, 423);
  assert.equal((await edit(c => { c.secs[1].subs.splice(0, 1); })).status, 423, 'deleting a locked one is a change too');
  assert.equal((await edit(c => { c.secs[1].subs[1].blocks[0].text = 'Use TAC 3.'; })).status, 200, 'Radio wasn’t sent, so it’s editable');
  assert.equal((await E('POST', `/api/docs/${doc}/submit`, {})).status, 409, 'the full draft waits for the section');
  assert.equal((await E('POST', `/api/docs/${doc}/sections/s2/send`, {})).status, 409, 'its subsections are already out');

  // the approver approves it into the full draft: signed off there, nothing published
  assert.equal((await E('POST', `/api/docs/${doc}/change-drafts/${cid}/merge`, {})).status, 403);
  const m = await A('POST', `/api/docs/${doc}/change-drafts/${cid}/merge`, { note: 'Good.' });
  assert.equal(m.status, 200); assert.equal(m.body.signed, 2);
  d = (await A('GET', `/api/docs/${doc}`)).body;
  assert.equal(d.doc.latest_version, 1, 'nothing published');
  const rv = Object.fromEntries(d.review.map(x => [x.id, x.approved]));
  assert.deepEqual([rv.u3, rv.u5, rv.u1, rv.u4], [true, true, false, false]);
  assert.equal((await edit(c => { c.secs[1].subs[0].blocks[0].text = 'Answer within 10 seconds.'; })).status, 200, 'unlocked again');
  d = (await A('GET', `/api/docs/${doc}`)).body;
  assert.equal(d.review.find(x => x.id === 'u3').approved, false, 'editing clears the sign-off as usual');
});

test('publish now: only that Section changes, and the full draft keeps its other edits with no conflict', async () => {
  const cid = (await E('POST', `/api/docs/${doc}/sections/s2/send`, {})).body.id;
  const p = await A('POST', `/api/docs/${doc}/publish?change=${cid}`, { approve_rest: true });
  assert.equal(p.status, 200); assert.equal(p.body.conflicts, 0);
  const pub = (await A('GET', `/api/docs/${doc}?view=published`)).body.content;
  assert.equal(text(pub, 'u3'), 'Answer within 10 seconds.'); assert.equal(text(pub, 'u4'), 'Use TAC 3.');
  assert.equal(text(pub, 'u1'), 'Why we answer.', 'Section I’s draft edit isn’t published');
  const d = (await A('GET', `/api/docs/${doc}`)).body;
  assert.equal(text(d.content, 'u1'), 'Why we answer, rewritten.');
  assert.deepEqual(d.review.map(x => x.id), ['u1'], 'only Section I still differs');
  assert.ok(d.content.secs[1].subs.find(u => u.id === 'u3').by, 'the full draft has the approval stamp');
});

test('sent back by an approver, or taken back by an editor: into the full draft, unlocked', async () => {
  await edit(c => { c.secs[0].subs[1].blocks[0].text = 'Everyone on shift.'; });
  let cid = (await E('POST', `/api/docs/${doc}/sections/s1/send`, {})).body.id;
  const b = await A('POST', `/api/docs/${doc}/return?change=${cid}`, { note: 'Tighten the purpose.' });
  assert.equal(b.status, 200);
  let row = await db('change_drafts').where({ id: cid }).first();
  assert.equal(row.state, 'returned');
  assert.equal((await edit(c => { c.secs[0].subs[0].blocks[0].text = 'Why we answer, tightened.'; })).status, 200);

  cid = (await E('POST', `/api/docs/${doc}/sections/s1/send`, {})).body.id;
  assert.equal((await E('POST', `/api/docs/${doc}/change-drafts/${cid}/take-back`, {})).status, 200);
  row = await db('change_drafts').where({ id: cid }).first();
  assert.equal(row.state, 'taken back');
  assert.equal((await E('POST', `/api/docs/${doc}/submit`, {})).status, 200, 'nothing waiting now, so the full draft can go');
  const acts = (await db('audit').where('action', 'like', 'section.%').orderBy('id').select('action')).map(r => r.action);
  assert.deepEqual(acts, ['section.send', 'section.merge', 'section.send', 'section.send', 'section.return', 'section.send', 'section.takeback']);
});

test('from a change draft: the Section moves out while it waits, and comes back signed off, published, or as it was', async () => {
  // the full draft is waiting for approval from the last test; change drafts carry on regardless
  const cid = (await E('POST', `/api/docs/${doc}/change-drafts`, { title: 'Spring cleanup', subs: ['u2', 'u4'] })).body.id;
  const editC = async fn => { const d = (await E('GET', `/api/docs/${doc}?change=${cid}`)).body; fn(d.content); return E('PUT', `/api/docs/${doc}/draft?change=${cid}`, { content: d.content, rev: d.rev }); };
  assert.equal((await editC(c => { c.secs[0].subs[1].blocks[0].text = 'Scope, spring.'; c.secs[1].subs[1].blocks[0].text = 'Use TAC 4.'; })).status, 200);
  const s = await E('POST', `/api/docs/${doc}/sections/s2/send?change=${cid}`, { note: 'Radio is done.' });
  assert.equal(s.status, 200); assert.equal(s.body.title, 'Section II: Procedures (from “Spring cleanup”)'); assert.equal(s.body.subs, 1);
  let p = (await E('GET', `/api/docs/${doc}?change=${cid}`)).body;
  assert.deepEqual(p.change.subs, ['u2'], 'Radio moved out while it waits');
  assert.equal(p.changes.find(x => x.id === s.body.id).parent_id, cid);
  assert.equal((await E('POST', `/api/docs/${doc}/submit?change=${cid}`, {})).status, 409);
  assert.equal((await A('POST', `/api/docs/${doc}/publish?change=${cid}`, { approve_rest: true })).status, 409);
  assert.equal((await E('POST', `/api/docs/${doc}/change-drafts`, { title: 'Grab', subs: ['u4'] })).status, 409, 'still taken');

  // approved back into the change draft: signed off there
  const m = await A('POST', `/api/docs/${doc}/change-drafts/${s.body.id}/merge`, {});
  assert.equal(m.status, 200); assert.equal(m.body.into, cid); assert.equal(m.body.signed, 1);
  p = (await A('GET', `/api/docs/${doc}?change=${cid}`)).body;
  assert.deepEqual(p.change.subs.sort(), ['u2', 'u4']);
  assert.equal(text(p.content, 'u4'), 'Use TAC 4.');
  assert.deepEqual(p.review.map(r => [r.id, r.approved]).sort(), [['u2', false], ['u4', true]]);

  // published on its own: it leaves the change draft for good
  const s2 = (await E('POST', `/api/docs/${doc}/sections/s2/send?change=${cid}`, {})).body.id;
  assert.equal((await A('POST', `/api/docs/${doc}/publish?change=${s2}`, { approve_rest: true })).status, 200);
  assert.equal(text((await A('GET', `/api/docs/${doc}?view=published`)).body.content, 'u4'), 'Use TAC 4.');
  p = (await A('GET', `/api/docs/${doc}?change=${cid}`)).body;
  assert.deepEqual(p.change.subs, ['u2']);

  // taken back: as it was, not signed off
  const s3 = (await E('POST', `/api/docs/${doc}/sections/s1/send?change=${cid}`, {})).body.id;
  const tb = await E('POST', `/api/docs/${doc}/change-drafts/${s3}/take-back`, {});
  assert.equal(tb.status, 200); assert.equal(tb.body.into, cid);
  p = (await A('GET', `/api/docs/${doc}?change=${cid}`)).body;
  assert.deepEqual(p.change.subs, ['u2']); assert.equal(text(p.content, 'u2'), 'Scope, spring.');
  assert.deepEqual(p.review.map(r => [r.id, r.approved]), [['u2', false]]);
  assert.equal((await E('POST', `/api/docs/${doc}/submit?change=${cid}`, {})).status, 200, 'nothing waiting, so it can go');
});
