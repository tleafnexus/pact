'use strict';
// RM-36 suggest a change only from people tied to the document.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-suggest-'));
const { app, migrate, peopleTick } = require('../server/index.js');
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
async function person(username, name, dept, role) {
  const id = (await A('POST', '/api/admin/users', { username, name, password: 'password123' })).body.id;
  const c = client();
  await c('POST', '/api/login', { username, password: 'password123' });
  await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  if (dept) await A('PUT', `/api/admin/depts/${dept}/members/${id}`, { role });
  return (U[username] = { id, c });
}
const content = t => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: 'Chief', date: '2020-01-01', blocks: [{ id: 'b1', type: 'p', text: t, items: [] }] }] }] });
let ecc, other, docId;
const sug = c => c('POST', `/api/docs/${docId}/suggestions`, { block: 'b1', text: 'Use channel 9.', why: 'Channel 1 was retired.' });
const can = async c => (await c('GET', `/api/docs/${docId}`)).body.can_suggest;

test('only people tied to the document can suggest a change', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', sample: { title: 'Radio Procedures', content: content('Use channel 1.') } });
  ecc = (await A('GET', '/api/me')).body.depts[0].id;
  other = (await A('POST', '/api/admin/depts', { code: 'FIN', name: 'Finance' })).body.id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'all' });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  await person('val', 'Val Viewer', ecc, 'viewer');
  await person('fred', 'Fred Finance', other, 'viewer');
  await person('sam', 'Sam Steward', null, null);
  await person('cara', 'Cara Chain', other, 'viewer');
  // department member (viewer): yes
  assert.equal(await can(U.val.c), true);
  assert.equal((await sug(U.val.c)).status, 200);
  // can read (published to everyone) but not tied to it: no button, and the server refuses
  assert.equal(await can(U.fred.c), false);
  const r = await sug(U.fred.c);
  assert.equal(r.status, 403); assert.match(r.body.error, /ECC and the people who work on this document/);
  // a part on the document itself counts: here, a role on just this document
  const viewer = (await db('roles').where({ key: 'viewer' }).first()).id;
  assert.equal((await A('POST', `/api/docs/${docId}/people`, { role: 'role', role_id: viewer, user_id: U.cara.id })).status, 200);
  assert.equal(await can(U.cara.c), true);
  assert.equal((await sug(U.cara.c)).status, 200);
});

test('shared read-only: only when the approvers turn it on', async () => {
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${docId}/people`, { role: 'reader', user_id: U.sam.id })).status, 200);
  assert.equal(await can(U.sam.c), false);
  assert.equal((await sug(U.sam.c)).status, 403);
  assert.equal((await U.val.c('PUT', `/api/docs/${docId}/suggest-shared`, { on: true })).status, 403, 'approvers only');
  assert.equal((await A('PUT', `/api/docs/${docId}/suggest-shared`, { on: true })).status, 200);
  assert.equal((await A('GET', `/api/docs/${docId}/people`)).body.suggest_shared, true);
  assert.equal(await can(U.sam.c), true);
  assert.equal((await sug(U.sam.c)).status, 200);
  // turning it off again: their suggestion stays and is still decided as usual, but no new ones
  await A('PUT', `/api/docs/${docId}/suggest-shared`, { on: false });
  assert.equal((await sug(U.sam.c)).status, 403);
  const mine = (await db('suggestions').where({ doc_id: docId, user_id: U.sam.id }));
  assert.equal(mine.length, 1); assert.equal(mine[0].status, 'open');
  assert.ok((await A('GET', `/api/docs/${docId}`)).body.suggestions.some(s => s.id === mine[0].id));
});
