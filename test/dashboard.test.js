'use strict';
// RM-25 dashboard: cards by permission, last visit, pins and search.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-dash-'));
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
const A = client(), U = {};
async function person(username, name, dept, role) {
  const id = (await A('POST', '/api/admin/users', { username, name, password: 'password123' })).body.id;
  const c = client();
  await c('POST', '/api/login', { username, password: 'password123' });
  await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  if (dept) await A('PUT', `/api/admin/depts/${dept}/members/${id}`, { role });
  U[username] = { id, c };
}
const P = (id, text) => ({ id, type: 'p', text, items: [] });
const sub = (id, title, text, extra) => ({ id, title, by: 'Old Chief', date: '2020-01-01', blocks: [P(id + 'b', text)], ...(extra || {}) });
const content = () => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Calls', subs: [sub('u1', 'Answering', 'Answer every 911 call within ten seconds.'), sub('u2', 'Transfers', 'Transfer fire calls to the fire channel.'), sub('u3', 'Pay', 'Overtime pay grades.', { restricted: true })] }] });
let docId, trn;
const dash = async (u, q = '') => (await (u === 'ada' ? A : U[u].c)('GET', '/api/dashboard' + q)).body;
const cardOf = (d, k) => d.cards.find(c => c.key === k);
async function edit(c, fn, q = '') {
  const d = (await c('GET', `/api/docs/${docId}${q}`)).body; fn(d.content);
  return c('PUT', `/api/docs/${docId}/draft${q}`, { content: d.content, rev: d.rev });
}

test('setup', async () => {
  await A('POST', '/api/setup', { username: 'ada', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', sample: { title: 'Call Handling SOP', content: content() } });
  trn = (await A('GET', '/api/me')).body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  await person('eddie', 'Eddie Editor', trn, 'editor');
  await person('appy', 'Appy Approver', trn, 'approver');
  await person('vera', 'Vera Viewer', trn, 'viewer');
  await person('kim', 'Kim Expert', trn, 'editor');
  await person('olive', 'Olive Outside', null, null);
});

test('RM-25: a viewer sees a short page; what changed since the last visit; caught up', async () => {
  const d = await dash('vera');
  assert.equal(d.caught_up, true);
  const ch = cardOf(d, 'changed');
  assert.equal(ch.count, 1); assert.equal(ch.items[0].title, 'Call Handling SOP'); assert.equal(ch.items[0].link, `#doc-${docId}`, 'version 1: nothing to compare with');
  assert.deepEqual(d.cards.map(c => c.key), ['changed'], 'nothing for editors or approvers');
  assert.equal((await dash('olive')).cards.length, 0, 'someone outside the department sees none of it');
  // a second look moments later is the same visit
  const again = await dash('vera');
  assert.equal(again.since, d.since);
  // after a break, the next visit starts from the last one, so nothing old shows as new
  await db('doc_versions').where({ doc_id: docId }).update({ published_at: new Date(Date.now() - 3 * 3600e3).toISOString() }); // published before her last visit
  await db('users').where({ id: U.vera.id }).update({ visit_at: new Date(Date.now() - 2 * 3600e3).toISOString() });
  const later = await dash('vera');
  assert.ok(later.since > d.since); assert.equal(cardOf(later, 'changed'), undefined);
});

test('RM-25.2/25.3: a draft moves from the editor’s card to the approver’s, and back when sent back', async () => {
  assert.equal((await edit(U.eddie.c, c => { c.secs[0].subs[0].blocks[0].text = 'Answer every 911 call within ten seconds, every time.'; })).status, 200);
  assert.equal(cardOf(await dash('eddie'), 'drafts').items[0].title, 'Call Handling SOP');
  await U.eddie.c('POST', `/api/docs/${docId}/submit`, { note: 'ready' });
  const ap = await dash('appy');
  assert.equal(cardOf(ap, 'signoff').items[0].title, 'Call Handling SOP'); assert.match(cardOf(ap, 'signoff').items[0].sub, /Sent by Eddie Editor/);
  assert.equal(ap.caught_up, false);
  assert.equal(cardOf(await dash('eddie'), 'drafts'), undefined, 'not his to work on while it waits');
  await U.appy.c('POST', `/api/docs/${docId}/return`, { note: 'Say what counts as answered' });
  const sb = cardOf(await dash('eddie'), 'sentback');
  assert.equal(sb.items[0].sub, 'Sent back: Say what counts as answered');
  assert.equal(cardOf(await dash('appy'), 'signoff'), undefined);
});

test('RM-25.3: with an approval chain, only the approver whose turn it is; delegated ones are marked', async () => {
  await A('PUT', `/api/docs/${docId}/chain`, { mode: 'order', steps: [(await A('GET', '/api/me')).body.user.id, U.appy.id] });
  await U.eddie.c('POST', `/api/docs/${docId}/submit`, {});
  assert.equal(cardOf(await dash('appy'), 'signoff'), undefined, 'not Appy’s turn yet');
  assert.match(cardOf(await dash('ada'), 'signoff').items[0].sub, /approval 1 of 2/);
  await A('POST', `/api/docs/${docId}/approve`, {});
  assert.match(cardOf(await dash('appy'), 'signoff').items[0].sub, /approval 2 of 2/);
  // Appy is away: Vera approves for her
  const t = new Date(), day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  assert.equal((await U.appy.c('POST', '/api/delegations', { scope: 'dept', dept_id: trn, delegate_id: U.vera.id, starts_on: day, ends_on: day })).status, 200);
  const v = cardOf(await dash('vera'), 'signoff');
  assert.equal(v.items[0].tag, 'For Appy Approver');
  await U.appy.c('POST', `/api/docs/${docId}/approve`, {});
  assert.equal((await U.appy.c('POST', `/api/docs/${docId}/publish`, { approve_rest: true, ignore_open_reviews: true })).status, 200);
  await A('PUT', `/api/docs/${docId}/chain`, { steps: [] });
  const d = (await U.appy.c('GET', '/api/delegations')).body[0];
  await U.appy.c('PUT', `/api/delegations/${d.id}`, { end: true });
  // the new version shows as changed for Vera, linked to the changes since the version before
  const ch = cardOf(await dash('vera'), 'changed');
  assert.match(ch.items[0].sub, /Edition 1, Change 1/); assert.equal(ch.items[0].link, `#doc-${docId}-since-1`);
});

test('RM-25: reviews, reports, suggestions and memos each reach the right card', async () => {
  const r = await U.appy.c('POST', `/api/docs/${docId}/assignments`, { reviewer_id: U.vera.id, subs: ['u2'], due_on: null });
  assert.equal(cardOf(await dash('vera'), 'reviews').items[0].link, `#doc-${docId}-report`);
  await U.vera.c('PUT', `/api/assignments/${r.body.id}`, { submit: true, report: { overall: 'Fine', notes: { u2: { rating: 'none' } } } });
  assert.equal(cardOf(await dash('appy'), 'reports').items[0].link, `#doc-${docId}-reviews`);
  assert.equal(cardOf(await dash('eddie'), 'reports'), undefined, 'editors don’t handle reviews');
  // a reader's suggestion
  assert.equal((await U.vera.c('POST', `/api/docs/${docId}/suggestions`, { block: 'u2b', text: 'Transfer fire calls on Fire Dispatch 1.', why: 'Channel renamed' })).status, 200);
  assert.equal(cardOf(await dash('eddie'), 'suggestions').items[0].sub, '1 suggested change from readers');
  const y = cardOf(await dash('vera'), 'yours');
  assert.equal(y.items[0].sub, 'Waiting for a decision'); assert.match(y.items[0].title, /Call Handling SOP · 1\.2\.1/);
  // a memo in effect, then due for its yearly review
  assert.equal((await U.eddie.c('PUT', `/api/docs/${docId}/memos/m1`, { data: { no: 'Memo 2026-01', title: 'Radio outage', targets: ['u2b'], date: '2026-01-01', days: 0 } })).status, 200);
  assert.equal(cardOf(await dash('vera'), 'memos').items[0].title, 'Memo 2026-01: Radio outage');
  const row = await db('memos').where({ id: 'm1' }).first(), m = JSON.parse(row.data); m.review = '2026-01-02';
  await db('memos').where({ id: 'm1' }).update({ data: JSON.stringify(m) });
  const md = cardOf(await dash('appy'), 'memodecide');
  assert.match(md.items[0].sub, /yearly review due 2026-01-02/);
  assert.equal(cardOf(await dash('eddie'), 'memodecide'), undefined);
});

test('RM-25: full reviews coming due, an expert’s parts, and Needs attention', async () => {
  await db('doc_versions').where({ doc_id: docId }).update({ effective_on: '2020-01-01', full_review: false, change_no: 1 });
  await db('doc_versions').where({ doc_id: docId, version: 1 }).update({ change_no: 0 });
  const due = cardOf(await dash('appy'), 'due');
  assert.match(due.items[0].sub, /^Overdue: was due 2021-01-01/); assert.equal(due.items[0].warn, true);
  const t = new Date(); t.setDate(t.getDate() + 10);
  const soon = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  assert.equal((await A('POST', `/api/docs/${docId}/people`, { role: 'expert', user_id: U.kim.id, subs: ['u1'], next_due: soon })).status, 200);
  assert.match(cardOf(await dash('kim'), 'expert').items[0].sub, new RegExp(`1\\.1 come due ${soon}`));
  await U.olive.c('POST', '/api/requests', { dept_id: trn, reason: 'Union' });
  const at = cardOf(await dash('ada'), 'attention');
  assert.ok(at.items.some(x => /read-access request/.test(x.title) && x.link === '#admin/people/requests')); assert.equal(at.more, '#admin');
  assert.equal(cardOf(await dash('appy'), 'attention').items.length, 1, 'approvers decide access requests by default');
  assert.equal(cardOf(await dash('eddie'), 'attention'), undefined);
});

test('RM-25.1: pins, and searching every document you can read', async () => {
  assert.equal((await U.vera.c('PUT', `/api/docs/${docId}/pin`, { pin: true })).body.pinned, true);
  assert.equal(cardOf(await dash('vera'), 'pinned').items[0].id, docId);
  assert.equal((await U.olive.c('PUT', `/api/docs/${docId}/pin`, { pin: true })).status, 404, 'only documents you can read');
  const s = (await U.vera.c('GET', '/api/search?q=ten seconds')).body;
  assert.equal(s.hits[0].link, `#doc-${docId}-at-u1`); assert.equal(s.hits[0].where, '1.1.1'); assert.match(s.hits[0].text, /ten seconds/);
  assert.equal((await U.vera.c('GET', '/api/search?q=overtime')).body.hits.length, 1, 'members find department-only text');
  assert.equal((await U.olive.c('GET', '/api/search?q=seconds')).body.hits.length, 0, 'nothing from a document you can’t read');
  assert.equal((await U.vera.c('GET', '/api/search?q=call handling')).body.hits[0].where, 'Title');
  await U.vera.c('PUT', `/api/docs/${docId}/pin`, { pin: false });
  assert.equal(cardOf(await dash('vera'), 'pinned'), undefined);
  // peeking (for "view as", RM-28) doesn't count as a visit
  const before = (await db('users').where({ id: U.vera.id }).first()).visit_at;
  await dash('vera', '?peek=1');
  assert.equal((await db('users').where({ id: U.vera.id }).first()).visit_at, before);
});
