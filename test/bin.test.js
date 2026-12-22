'use strict';
// Recycle bin (RM-07) and suggested changes from readers (RM-09).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-bin-'));
const { app, migrate, purgeOld } = require('../server/index.js');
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
const A = client(), E = client(), V = client(), R = client(), O = client();
let deptId, docId, ids = {};
const P = (id, text, items) => ({ id, type: 'p', text, items: items || [] });
const content = () => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Uniforms', subs: [
  { id: 'u1', title: 'Dress Code', by: '', date: '', blocks: [P('b1', 'Wear the uniform.', [{ id: 'i1', text: 'Shirts tucked in', items: [] }])] },
  { id: 'u2', title: 'Contacts', by: '', date: '', restricted: true, blocks: [P('b2', 'Call the supervisor.')] }] }] });
const bell = async c => (await c('GET', '/api/notifications')).body.items;

test('setup', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'HR', deptName: 'Human Resources', sample: { title: 'Uniform Policy', type: 'sop', content: content() } });
  deptId = (await A('GET', '/api/me')).body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'all' });
  const other = (await A('POST', '/api/admin/depts', { code: 'PW', name: 'Public Works' })).body.id;
  for (const [c, u, n, role, dept] of [[E, 'ed', 'Ed Editor', 'editor', deptId], [V, 'vi', 'Vi Viewer', 'viewer', deptId], [R, 'rae', 'Rae Reviewer', 'viewer', deptId], [O, 'ollie', 'Ollie Other', 'viewer', other]]) {
    ids[u] = (await A('POST', '/api/admin/users', { username: u, name: n, password: 'password123' })).body.id;
    await A('PUT', `/api/admin/depts/${dept}/members/${ids[u]}`, { role });
    await c('POST', '/api/login', { username: u, password: 'password123' });
    await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  }
});

test('suggestions: only on published text the reader can see, with a reason', async () => {
  assert.ok([403, 404].includes((await V('POST', `/api/docs/${docId}/suggestions`, { block: 'b1', why: 'out of date' })).status), 'nothing published yet');
  await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true });
  assert.equal((await V('GET', `/api/docs/${docId}`)).body.can_suggest, true);
  assert.equal((await V('POST', `/api/docs/${docId}/suggestions`, { block: 'b1', text: 'Wear the new uniform.', why: '' })).status, 400, 'needs a reason');
  assert.equal((await V('POST', `/api/docs/${docId}/suggestions`, { block: 'u1', why: 'whole thing' })).status, 400, 'a paragraph, not a subsection');
  // RM-36: another department can read it but not suggest, unless it's shared with them and the approvers allow it
  assert.equal((await O('GET', `/api/docs/${docId}`)).body.can_suggest, false);
  assert.equal((await O('POST', `/api/docs/${docId}/suggestions`, { block: 'i1', why: 'Polos aren’t tucked in' })).status, 403);
  const ollie = (await db('users').where({ username: 'ollie' }).first()).id;
  assert.equal((await A('POST', `/api/docs/${docId}/people`, { role: 'reader', user_id: ollie })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${docId}/suggest-shared`, { on: true })).status, 200);
  assert.equal((await O('POST', `/api/docs/${docId}/suggestions`, { block: 'b2', why: 'wrong number' })).status, 400, 'can’t suggest on a part you can’t see');
  const s1 = await V('POST', `/api/docs/${docId}/suggestions`, { block: 'b1', text: 'Wear the **new** uniform.', why: 'New vendor in July' });
  assert.equal(s1.status, 200);
  const s2 = await O('POST', `/api/docs/${docId}/suggestions`, { block: 'i1', why: 'Polos aren’t tucked in' });
  assert.equal(s2.status, 200);
  const s3 = await V('POST', `/api/docs/${docId}/suggestions`, { block: 'b2', text: 'Call the shift supervisor.', why: 'clearer' });
  assert.equal(s3.status, 200);
  ids.s1 = s1.body.id; ids.s2 = s2.body.id; ids.s3 = s3.body.id;
  const eb = await bell(E);
  assert.ok(eb.some(n => n.kind === 'suggestion.new' && /Vi Viewer suggested a change to 1\.1\.1 in “Uniform Policy”/.test(n.title) && n.link === `#doc-${docId}-suggestions`));
  // editors see them on the full draft; readers see their own
  const ed = (await E('GET', `/api/docs/${docId}`)).body;
  assert.equal(ed.suggestions.length, 3);
  assert.equal(ed.suggestions.find(x => x.id === ids.s2).label, '1.1.1 A');
  const mine = (await V('GET', `/api/docs/${docId}`)).body.suggestions;
  assert.deepEqual(mine.map(x => x.id).sort(), [ids.s1, ids.s3].sort());
  assert.equal(mine[0].status, 'open');
});

test('a reviewer sorts suggestions in their subsections; the editor decides', async () => {
  const a = (await A('POST', `/api/docs/${docId}/assignments`, { reviewer_id: ids.rae, subs: ['u1'], include_sugg: true })).body;
  assert.equal(a.include_sugg, true);
  const rd = (await R('GET', `/api/docs/${docId}`)).body;
  assert.deepEqual(rd.suggestions.map(x => x.id).sort(), [ids.s1, ids.s2].sort(), 'only those in the assigned subsections');
  assert.equal((await R('POST', `/api/suggestions/${ids.s3}/recommend`, { rec: 'approve' })).status, 403);
  assert.equal((await R('POST', `/api/suggestions/${ids.s1}/recommend`, { rec: 'amend', note: 'keep it plain', text: 'Wear the new uniform.' })).status, 200);
  assert.equal((await V('POST', `/api/suggestions/${ids.s1}/recommend`, { rec: 'approve' })).status, 403);
  const recs = (await E('GET', `/api/docs/${docId}`)).body.suggestions.find(x => x.id === ids.s1).recs;
  assert.equal(recs[0].rec, 'amend'); assert.equal(recs[0].name, 'Rae Reviewer');
  // decisions
  assert.equal((await V('POST', `/api/suggestions/${ids.s1}/decide`, { action: 'accept' })).status, 403, 'viewers can’t decide');
  assert.equal((await E('POST', `/api/suggestions/${ids.s2}/decide`, { action: 'accept' })).status, 400, 'no wording to apply');
  assert.equal((await E('POST', `/api/suggestions/${ids.s1}/decide`, { action: 'modify', text: 'Wear the new uniform.', reason: 'Plain wording' })).status, 200);
  const d = (await E('GET', `/api/docs/${docId}`)).body;
  assert.equal(d.content.secs[0].subs[0].blocks[0].text, 'Wear the new uniform.');
  assert.equal(d.content.secs[0].subs[0].note, 'New vendor in July', 'the reason fills the subsection’s reason');
  assert.ok(d.review.some(x => x.id === 'u1'), 'needs sign-off like any change');
  assert.equal(d.suggestions.length, 2);
  await E('POST', `/api/suggestions/${ids.s2}/decide`, { action: 'done', reason: 'Rewrote the list by hand' });
  await A('POST', `/api/suggestions/${ids.s3}/decide`, { action: 'decline', reason: 'Supervisor is correct' });
  assert.equal((await E('POST', `/api/suggestions/${ids.s3}/decide`, { action: 'accept' })).status, 409);
  const vb = await bell(V);
  assert.ok(vb.some(n => n.kind === 'suggestion.modified' && /accepted with changes your suggested change to 1\.1\.1/.test(n.title) && n.body === 'Note: Plain wording'));
  assert.ok(vb.some(n => n.kind === 'suggestion.declined' && n.body === 'Reason: Supervisor is correct'));
  assert.ok((await bell(O)).some(n => n.kind === 'suggestion.done'));
  const mine = (await V('GET', `/api/docs/${docId}`)).body.suggestions;
  assert.equal(mine.find(x => x.id === ids.s3).status, 'declined');
  // withdraw
  const s4 = (await V('POST', `/api/docs/${docId}/suggestions`, { block: 'b1', why: 'typo' })).body.id;
  assert.equal((await O('DELETE', `/api/suggestions/${s4}`)).status, 403);
  assert.equal((await V('DELETE', `/api/suggestions/${s4}`)).status, 200);
});

test('recycle bin: delete, hidden, restore; purge by hand or after 30 days', async () => {
  await A('PUT', `/api/docs/${docId}/non-record`, { on: true, reason: 'Practice copy' }); // RM-32.3: only non-records are deleted
  assert.equal((await E('DELETE', `/api/docs/${docId}`, { confirm: 'Uniform Policy' })).status, 403);
  assert.equal((await A('DELETE', `/api/docs/${docId}`, { confirm: 'Wrong' })).status, 400);
  const r = await A('DELETE', `/api/docs/${docId}`, { confirm: 'Uniform Policy', reason: 'Test' });
  assert.equal(r.status, 200); assert.ok(r.body.purge_on);
  assert.equal((await A('GET', '/api/docs')).body.length, 0);
  assert.equal((await V('GET', `/api/docs/${docId}`)).status, 404);
  assert.equal((await R('GET', '/api/assignments/mine')).body.length, 0, 'open reviews on it are hidden');
  const bin = (await A('GET', '/api/recycle')).body;
  assert.equal(bin.length, 1); assert.equal(bin[0].title, 'Uniform Policy'); assert.equal(bin[0].reason, 'Test'); assert.equal(bin[0].deleted_by, 'Ada Admin');
  assert.equal((await E('GET', '/api/recycle')).body.length, 0, 'only department admins see it');
  assert.equal((await E('POST', `/api/docs/${docId}/restore`)).status, 403);
  assert.equal((await A('POST', `/api/docs/${docId}/restore`)).status, 200);
  assert.equal((await V('GET', `/api/docs/${docId}`)).status, 200, 'back, with everything');
  assert.equal((await A('GET', `/api/docs/${docId}`)).body.suggestions.length, 0);
  // purge by hand
  await A('DELETE', `/api/docs/${docId}`, { confirm: 'Uniform Policy' });
  assert.equal((await A('POST', `/api/docs/${docId}/purge`, { confirm: 'nope' })).status, 400);
  assert.equal((await A('POST', `/api/docs/${docId}/purge`, { confirm: 'Uniform Policy' })).status, 200);
  assert.equal((await A('GET', '/api/recycle')).body.length, 0);
  assert.equal((await db('suggestions').count({ n: '*' }))[0].n, 0);
  // automatic purge after 30 days
  const id2 = (await A('POST', '/api/docs', { dept_id: deptId, title: 'Old doc', type: 'other' })).body.id;
  await A('DELETE', `/api/docs/${id2}`, { confirm: 'Old doc' });
  assert.equal(await purgeOld(), 0);
  await db('docs').where({ id: id2 }).update({ deleted_at: new Date(Date.now() - 31 * 864e5).toISOString() });
  assert.equal(await purgeOld(), 1);
  assert.equal(await db('docs').where({ id: id2 }).first(), undefined);
  assert.ok(await db('audit').where({ action: 'doc.purge', target: `doc:${id2}` }).first());
});

test('site admins can change a name and username; published approval stamps keep the old name', async () => {
  const id = (await A('POST', '/api/docs', { dept_id: deptId, title: 'Name test', type: 'other', content: { meta: {}, refs: [], secs: [{ id: 'sx', title: 'S', subs: [{ id: 'ux', title: 'U', by: '', date: '', blocks: [{ id: 'bx', type: 'p', text: 'x', items: [] }] }] }] } })).body.id;
  await A('POST', `/api/docs/${id}/publish`, { approve_rest: true });
  assert.equal((await E('PUT', `/api/admin/users/${ids.vi}`, { name: 'Vi Married' })).status, 403);
  assert.equal((await A('PUT', `/api/admin/users/${ids.vi}`, { name: '' })).status, 400);
  assert.equal((await A('PUT', `/api/admin/users/${ids.vi}`, { username: 'ed' })).status, 409);
  assert.equal((await A('PUT', `/api/admin/users/${ids.vi}`, { username: 'has space' })).status, 400);
  assert.equal((await A('PUT', `/api/admin/users/${ids.vi}`, { name: 'Vi Newname', username: 'vi.newname' })).status, 200);
  const me = (await V('GET', '/api/me')).body.user;
  assert.equal(me.name, 'Vi Newname'); assert.equal(me.username, 'vi.newname');
  assert.ok((await bell(V)).some(n => n.kind === 'account.name' && /username is now vi\.newname/.test(n.title)));
  assert.equal((await client()('POST', '/api/login', { username: 'vi.newname', password: 'password1234' })).status, 200, 'same password, new username');
  // rename the admin who stamped the published version: the stamp keeps the old name
  const aid = (await A('GET', '/api/me')).body.user.id;
  await A('PUT', `/api/admin/users/${aid}`, { name: 'Ada Admin-Lovelace' });
  const pub = (await A('GET', `/api/docs/${id}?view=published`)).body;
  assert.equal(pub.content.secs[0].subs[0].by, 'Ada Admin');
  assert.equal(pub.versionInfo.published_by, 'Ada Admin', 'RM-47.4: records show the name used at the time');
  assert.equal((await A('GET', '/api/me')).body.user.name, 'Ada Admin-Lovelace');
  const log = (await A('GET', '/api/audit')).body;
  assert.equal(log.find(a => a.action === 'user.change' && a.target === 'vi').user_name, 'Ada Admin', 'done before the rename');
  assert.ok(await db('audit').where({ action: 'user.change', target: 'vi' }).first());
});
