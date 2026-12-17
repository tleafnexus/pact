'use strict';
// Change drafts (RM-10) and editions (RM-11).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-changes-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const N = require('../server/notify.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; N.setTestTransport({ sendMail: async () => ({}) }); });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });

function client() {
  let cookie = '';
  return async (method, url, body, form) => {
    const headers = { 'X-PACT': '1', cookie };
    if (!form) headers['content-type'] = 'application/json';
    const r = await fetch(base + url, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
const A = client(), O = client();
let docId, oid;
const P = (id, text) => ({ id, type: 'p', text, items: [] });
const sub = (id, title, text, extra) => ({ id, title, by: 'Old Director', date: '2019-05-01', blocks: [P(id + 'b', text)], ...(extra || {}) });
const content = () => ({ meta: {}, refs: [{ key: 'IPRA', text: 'Inspection of Public Records Act' }], secs: [
  { id: 's1', title: 'Uniforms', subs: [sub('u1', 'Dress Code', 'Wear the uniform.'), sub('u2', 'Grooming', 'Keep hair neat.'), sub('u3', 'Badges', 'Show your badge.', { restricted: true })] },
  { id: 's2', title: 'Equipment', subs: [sub('u4', 'Radios', 'Carry a radio.')] }] });
const get = async (q = '') => (await A('GET', `/api/docs/${docId}${q}`)).body;
const subOf = (c, id) => c.secs.flatMap(s => s.subs).find(u => u.id === id);
const order = c => c.secs.map(s => s.subs.map(u => u.id).join(',')).join(' | ');
async function saveDraft(fn, q = '') {
  const d = await get(q);
  fn(d.content);
  const r = await A('PUT', `/api/docs/${docId}/draft${q}`, { content: d.content, rev: d.rev });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

test('setup: an imported baseline is Edition 1, Change 0', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'HR', deptName: 'Human Resources', sample: { title: 'Uniform Policy', content: content() } });
  docId = (await A('GET', '/api/docs')).body[0].id;
  assert.equal((await A('POST', `/api/docs/${docId}/change-drafts`, { title: 'Too early', subs: ['u1'] })).status, 409, 'needs a published version');
  const r = await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true });
  assert.equal(r.status, 200);
  const d = await get('?view=published');
  assert.equal(d.versionInfo.edition, 1); assert.equal(d.versionInfo.change_no, 0);
  assert.equal(d.dates.adopted, '2019-05-01'); assert.equal(d.dates.last_reviewed, '2019-05-01'); assert.equal(d.dates.next_due, '2020-05-01');
  oid = (await A('POST', '/api/admin/users', { username: 'ollie', name: 'Ollie Other', password: 'password123' })).body.id;
  await O('POST', '/api/login', { username: 'ollie', password: 'password123' });
  await O('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
});

let c1;
test('start a change draft: its own subsections only, new ones placed, one draft per subsection', async () => {
  assert.equal((await A('POST', `/api/docs/${docId}/change-drafts`, { title: '', subs: ['u1'] })).status, 400);
  const r = await A('POST', `/api/docs/${docId}/change-drafts`, { title: '1.1 Dress Code update, June 2026', subs: ['u1'], new: [{ title: 'Civility', sec: 's1', after: 'u1' }] });
  assert.equal(r.status, 200); c1 = r.body.id;
  const busy = await A('POST', `/api/docs/${docId}/change-drafts`, { title: 'Other', subs: ['u1', 'u4'] });
  assert.equal(busy.status, 409); assert.match(busy.body.error, /Dress Code.*already in the change draft “1\.1 Dress Code update/);
  const d = await get(`?change=${c1}`);
  assert.equal(d.view, 'change'); assert.equal(d.change.title, '1.1 Dress Code update, June 2026');
  assert.equal(d.change.subs.length, 2); assert.equal(d.change.new_subs.length, 1);
  const nid = d.change.new_subs[0];
  assert.equal(order(d.content), `u1,${nid},u2,u3 | u4`, 'the new subsection sits after 1.1');
  assert.ok(d.can.edit);
  assert.equal(d.changes.length, 1, 'listed on the document');
  // edits outside the change draft's subsections are ignored
  await saveDraft(c => {
    subOf(c, 'u1').blocks[0].text = 'Wear the **new** uniform.'; subOf(c, 'u1').note = 'New uniform vendor';
    subOf(c, nid).blocks = [P('nb1', 'Be civil.')];
    subOf(c, 'u2').blocks[0].text = 'SNEAKY EDIT';
    c.refs.push({ key: 'CIV', text: 'Civility guide' });
  }, `?change=${c1}`);
  const e = await get(`?change=${c1}`);
  assert.equal(subOf(e.content, 'u2').blocks[0].text, 'Keep hair neat.');
  assert.equal(subOf(e.content, 'u1').blocks[0].text, 'Wear the **new** uniform.');
  assert.deepEqual(e.review.map(x => x.id).sort(), ['u1', nid].sort());
  assert.ok(e.content.refs.some(x => x.key === 'CIV'));
});

test('a reviewer of a change draft reads only that change draft', async () => {
  const r = await A('POST', `/api/docs/${docId}/assignments?change=${c1}`, { reviewer_id: oid, subs: ['u1', 'u4'] });
  assert.equal(r.status, 200); assert.deepEqual(r.body.subs, ['u1'], 'only the change draft’s own subsections');
  assert.equal((await O('GET', `/api/docs/${docId}?change=${c1}`)).body.view, 'change');
  const full = await O('GET', `/api/docs/${docId}`);
  assert.equal(full.body.view, 'published', 'not the full draft, only what any reader sees');
  const bell = (await O('GET', '/api/notifications')).body.items[0];
  assert.equal(bell.link, `#doc-${docId}-c${c1}-report`);
  assert.equal((await A('GET', `/api/docs/${docId}/assignments`)).body.length, 0, 'the full draft has no reviews');
  assert.equal((await A('GET', `/api/docs/${docId}/assignments?change=${c1}`)).body.length, 1);
  // a suggestion accepted from a change-draft review goes into the change draft
  const aid = r.body.id;
  await O('PUT', `/api/assignments/${aid}`, { submit: true, report: { summary: 'ok', notes: { u1: { rating: 'minor', note: '', sugg: [{ block: 'u1b', text: 'Wear the new uniform at all times.', why: 'clearer' }] } } } });
  const sid = (await A('GET', `/api/docs/${docId}/assignments?change=${c1}`)).body[0].report.notes.u1.sugg[0].id;
  assert.equal((await A('POST', `/api/assignments/${aid}/suggestions/${sid}`, { action: 'accept' })).status, 200);
  assert.equal(subOf((await get(`?change=${c1}`)).content, 'u1').blocks[0].text, 'Wear the new uniform at all times.');
  assert.equal(subOf((await get()).content, 'u1').blocks[0].text, 'Wear the uniform.', 'the full draft is untouched');
});

test('publishing a change draft changes only its subsections and keeps the full draft in step', async () => {
  // the full draft also changed 1.1 (a conflict) and 1.2 (kept)
  await saveDraft(c => { subOf(c, 'u1').blocks[0].text = 'Wear the full-draft uniform.'; subOf(c, 'u2').blocks[0].text = 'Keep hair neat and short.'; });
  await A('POST', `/api/docs/${docId}/submit?change=${c1}`, { note: 'please' });
  assert.equal((await get(`?change=${c1}`)).change.state, 'submitted');
  assert.equal((await A('PUT', `/api/docs/${docId}/draft?change=${c1}`, { content: content(), rev: 99 })).status, 423);
  const r = await A('POST', `/api/docs/${docId}/publish?change=${c1}`, { approve_rest: true, note: 'June update' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.version, 2); assert.equal(r.body.edition, 1); assert.equal(r.body.change_no, 1); assert.equal(r.body.conflicts, 1);
  const v = await get('?view=published');
  assert.equal(v.versionInfo.title, '1.1 Dress Code update, June 2026');
  assert.equal(subOf(v.content, 'u1').blocks[0].text, 'Wear the new uniform at all times.');
  assert.equal(subOf(v.content, 'u1').by, 'Ada Admin'); assert.equal(subOf(v.content, 'u1').note, 'New uniform vendor');
  assert.equal(subOf(v.content, 'u2').blocks[0].text, 'Keep hair neat.', 'full-draft edits aren’t published with the change');
  assert.equal(subOf(v.content, 'u2').by, 'Old Director');
  assert.ok(v.content.refs.some(x => x.key === 'CIV'));
  assert.equal(v.dates.last_changed, new Date().toLocaleDateString('en-CA'));
  // the full draft: new subsection added in place, 1.2 kept, 1.1 waits for a choice
  const f = await get();
  const nid = f.content.secs[0].subs[1].id;
  assert.equal(subOf(f.content, nid).title, 'Civility');
  assert.equal(subOf(f.content, nid).note, undefined, 'reasons stay with the version');
  assert.equal(subOf(f.content, 'u2').blocks[0].text, 'Keep hair neat and short.');
  assert.equal(f.conflicts.length, 1); assert.equal(f.conflicts[0].sub, 'u1'); assert.equal(f.conflicts[0].change, '1.1 Dress Code update, June 2026');
  assert.ok(f.content.refs.some(x => x.key === 'CIV'));
  assert.deepEqual(f.review.map(x => x.id).sort(), ['u1', 'u2'], 'only the full draft’s own changes need sign-off');
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).status, 409, 'blocked until the editor chooses');
  assert.equal((await get(`?change=${c1}`)).change.state, 'published');
  assert.equal((await O('GET', `/api/docs/${docId}?change=${c1}`)).body.view, 'published', 'the review closed');
  // keep the draft's own text
  assert.equal((await A('POST', `/api/docs/${docId}/conflicts/u1`, { choice: 'mine' })).status, 200);
  const g = await get();
  assert.equal(g.conflicts.length, 0); assert.equal(subOf(g.content, 'u1').blocks[0].text, 'Wear the full-draft uniform.');
  assert.ok(g.review.some(x => x.id === 'u1'));
});

test('a full version published while a change draft is open: untouched subsections follow, edited ones conflict', async () => {
  const c2 = (await A('POST', `/api/docs/${docId}/change-drafts`, { title: 'Grooming and radios', subs: ['u2', 'u4'] })).body.id;
  await saveDraft(c => { subOf(c, 'u2').blocks[0].text = 'Change-draft grooming.'; }, `?change=${c2}`);
  await saveDraft(c => { subOf(c, 'u4').blocks[0].text = 'Carry a charged radio.'; });
  const r = await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true, full_review: true, title: 'Annual review 2026' });
  assert.equal(r.status, 200); assert.equal(r.body.edition, 2); assert.equal(r.body.change_no, 0);
  const d = await get(`?change=${c2}`);
  assert.equal(d.conflicts.length, 1); assert.equal(d.conflicts[0].sub, 'u2');
  assert.equal(subOf(d.content, 'u4').blocks[0].text, 'Carry a charged radio.', 'followed the new version');
  assert.equal(subOf(d.content, 'u2').blocks[0].text, 'Change-draft grooming.');
  assert.equal((await A('POST', `/api/docs/${docId}/publish?change=${c2}`, { approve_rest: true })).status, 409);
  await A('POST', `/api/docs/${docId}/conflicts/u2?change=${c2}`, { choice: 'theirs' });
  const e = await get(`?change=${c2}`);
  assert.equal(subOf(e.content, 'u2').blocks[0].text, 'Keep hair neat and short.');
  assert.equal(e.review.length, 0, 'nothing left to change');
  assert.equal((await A('POST', `/api/docs/${docId}/publish?change=${c2}`, { approve_rest: true })).status, 400);
  assert.equal((await A('DELETE', `/api/docs/${docId}/change-drafts/${c2}`)).status, 200);
  assert.equal((await get()).changes.length, 0);
  const p = await get('?view=published');
  assert.equal(p.dates.edition, 2); assert.equal(p.dates.change_no, 0); assert.equal(p.dates.last_reviewed, p.dates.last_changed);
});

test('make a memo permanent: the change draft starts from it and publishing rescinds it', async () => {
  await A('PUT', `/api/docs/${docId}/memos/m1`, { data: { no: 'Memo 2026-03', title: 'Radio check', targets: ['u4b'], body: 'Check radios daily.' } });
  const c3 = (await A('POST', `/api/docs/${docId}/change-drafts`, { title: 'Make Memo 2026-03 permanent', subs: ['u4'], memo_id: 'm1' })).body.id;
  const d = await get(`?change=${c3}`);
  assert.equal(d.change.memo.no, 'Memo 2026-03');
  await saveDraft(c => { subOf(c, 'u4').blocks[0].text = 'Carry a charged radio. Check it daily.'; }, `?change=${c3}`);
  const r = await A('POST', `/api/docs/${docId}/publish?change=${c3}`, { approve_rest: true, rescind_memo: true });
  assert.equal(r.status, 200); assert.equal(r.body.memo_rescinded, true); assert.equal(r.body.edition, 2); assert.equal(r.body.change_no, 1);
  const m = (await get('?view=published')).memos.find(x => x.id === 'm1');
  assert.equal(m.state, 'rescinded'); assert.match(m.log.slice(-1)[0].a, /made permanent in Edition 2, Change 1/);
});

test('full review with no changes, edition history, signed copies, review cycle', async () => {
  const before = (await get('?view=published')).dates;
  const r = await A('POST', `/api/docs/${docId}/full-review`, { note: 'Reviewed by the committee' });
  assert.equal(r.status, 200); assert.equal(r.body.edition, 3); assert.equal(r.body.change_no, 0);
  const d = (await get('?view=published')).dates;
  assert.equal(d.edition, 3); assert.equal(d.last_changed, before.last_changed, 'no text changed');
  // versions list
  const vs = (await A('GET', `/api/docs/${docId}/versions`)).body;
  assert.deepEqual(vs.map(v => `${v.edition}.${v.change_no}`), ['3.0', '2.1', '2.0', '1.1', '1.0']);
  assert.equal(vs[0].title, 'Full review, no changes'); assert.equal(vs[0].changed, 0);
  // edition history for the summary: Edition 2 started at version 3
  const ed = (await A('GET', `/api/docs/${docId}/edition?upto=4`)).body;
  assert.equal(ed.start, 3); assert.deepEqual(ed.versions.map(v => v.version), [3, 4]);
  assert.equal(ed.versions[1].title, 'Make Memo 2026-03 permanent'); assert.ok(ed.versions[1].content.secs);
  // signed copy of version 2 (it changed only open parts, so readers can open it)
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4 signed')], { type: 'application/pdf' }), 'signed.pdf');
  const fid = (await A('POST', `/api/docs/${docId}/files`, null, fd)).body.id;
  assert.equal((await A('POST', `/api/docs/${docId}/versions/2/signed`, { file_id: fid })).status, 200);
  assert.equal((await A('GET', `/api/docs/${docId}/versions`)).body.find(v => v.version === 2).signed, fid);
  assert.equal((await O('GET', `/api/files/${fid}`)).status, 200, 'readers can open a signed copy');
  // review cycle
  assert.equal((await A('PUT', `/api/docs/${docId}/settings`, { review_months: 7 })).status, 400);
  await A('PUT', `/api/docs/${docId}/settings`, { review_months: 24, adopted_on: '1998-07-01' });
  const e = (await get('?view=published')).dates;
  assert.equal(e.adopted, '1998-07-01'); assert.equal(e.review_months, 24);
  assert.equal(e.next_due, `${Number(e.last_reviewed.slice(0, 4)) + 2}${e.last_reviewed.slice(4)}`);
  // reminders: pretend the edition started long ago
  await db('doc_versions').where({ doc_id: docId, version: 5 }).update({ published_at: '2020-01-01T12:00:00Z' });
  await N.reminders();
  const bell = (await A('GET', '/api/notifications')).body.items;
  assert.ok(bell.some(n => n.kind === 'doc.review_overdue' && /was due for its full review on 2022-01-01/.test(n.title)));
});

test('RM-19: publishing is refused when nothing changed', async () => {
  const r = await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true });
  assert.equal(r.status, 409); assert.match(r.body.error, /Nothing to publish/);
  // a header change saved into the draft is ignored: the header isn't part of the draft (RM-14)
  await saveDraft(c => { c.meta.accent = '#123456'; });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).status, 409);
  // the first section number is content, so it still publishes
  await saveDraft(c => { c.meta.start = 3; });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true })).status, 200);
});

test('RM-14: the header is a setting: no version, no change number, applies everywhere, logged', async () => {
  const before = (await A('GET', `/api/docs/${docId}/versions`)).body;
  const pub = (await A('GET', `/api/docs/${docId}?view=published`)).body;
  assert.equal(pub.content.meta.start, 3, 'start stays content');
  const h = { ...pub.content.meta, accent: '#0e5a8a', org: 'Bernalillo County Emergency Communications', layout: 'modern' }; delete h.start;
  const O2 = O; // a reader can't change it
  assert.equal((await O2('PUT', `/api/docs/${docId}/header`, { header: h })).status, 403);
  const r = await A('PUT', `/api/docs/${docId}/header`, { header: { ...h, start: 9 } });
  assert.equal(r.status, 200); assert.equal(r.body.changed, 3);
  assert.equal((await A('GET', `/api/docs/${docId}/versions`)).body.length, before.length, 'no new version');
  for (const q of ['?view=published', '', `?version=1`]) {
    const d = (await A('GET', `/api/docs/${docId}${q}`)).body;
    assert.equal(d.content.meta.accent, '#0e5a8a', q || 'draft'); assert.equal(d.content.meta.layout, 'modern');
  }
  assert.equal((await A('GET', `/api/docs/${docId}?view=published`)).body.content.meta.start, 3, 'the header can’t change the first section number');
  const p2 = (await A('GET', `/api/docs/${docId}?view=published`)).body;
  assert.equal(p2.dates.last_changed, pub.dates.last_changed); assert.equal(p2.dates.change_no, pub.dates.change_no);
  const hist = (await A('GET', `/api/docs/${docId}/header-history`)).body;
  assert.equal(hist.length, 1); assert.equal(hist[0].by, 'Ada Admin');
  assert.deepEqual(hist[0].changes.map(c => c.key).sort(), ['accent', 'layout', 'org']);
  assert.equal(hist[0].changes.find(c => c.key === 'accent').from, pub.content.meta.accent);
  // a draft saved with old header values doesn't undo it
  await saveDraft(c => { c.meta.accent = '#ffffff'; });
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.content.meta.accent, '#0e5a8a');
});

test('RM-14.5/14.6: default headers for new documents, and applying a department default', async () => {
  const me = (await A('GET', '/api/me')).body, deptId = me.depts[0].id;
  assert.equal((await O('PUT', '/api/header-default', { header: { accent: '#111111' } })).status, 403);
  await A('PUT', '/api/header-default', { header: { accent: '#222222', layout: 'minimal', org: 'ignored' } });
  await A('PUT', `/api/depts/${deptId}/header-default`, { header: { accent: '#333333', pgnum: 'sec' } });
  const id = (await A('POST', '/api/docs', { dept_id: deptId, title: 'New one', type: 'training', content: { meta: { accent: '#999999', org: 'From file' }, secs: [], refs: [] } })).body.id;
  const m = (await A('GET', `/api/docs/${id}`)).body.content.meta;
  assert.equal(m.accent, '#333333', 'department beats county'); assert.equal(m.layout, 'minimal', 'county beats built-in'); assert.equal(m.pgnum, 'sec');
  assert.equal(m.org, 'Human Resources'); assert.equal(m.doc, 'Training');
  const id2 = (await A('POST', '/api/docs', { dept_id: deptId, title: 'Kept', type: 'other', keep_header: true, content: { meta: { accent: '#999999', org: 'From file' }, secs: [], refs: [] } })).body.id;
  const m2 = (await A('GET', `/api/docs/${id2}`)).body.content.meta;
  assert.equal(m2.accent, '#999999'); assert.equal(m2.org, 'From file');
  // apply the department default to chosen documents, after a preview
  const pv = (await A('POST', `/api/depts/${deptId}/header-default/apply`, { preview: true })).body;
  const row = pv.docs.find(x => x.id === docId);
  assert.ok(row.changes.some(c => c.key === 'accent' && c.to === '#333333'));
  assert.equal(pv.docs.find(x => x.id === id).changes.length, 0, 'already matches');
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.content.meta.accent, '#0e5a8a', 'preview changes nothing');
  const ap = (await A('POST', `/api/depts/${deptId}/header-default/apply`, { doc_ids: [docId] })).body;
  assert.equal(ap.applied, 1);
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.content.meta.accent, '#333333');
  assert.equal((await A('GET', `/api/docs/${id2}`)).body.content.meta.accent, '#999999', 'not chosen');
  assert.ok((await A('GET', `/api/docs/${docId}/header-history`)).body[0].from_default);
});
