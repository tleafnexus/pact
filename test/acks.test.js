'use strict';
// RM-26 read and acknowledge.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-acks-'));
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
let trn, docId, viewerRole;
async function newVersion(text, extra) {
  const d = (await A('GET', `/api/docs/${docId}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = text;
  assert.equal((await A('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev })).status, 200);
  return A('POST', `/api/docs/${docId}/publish`, { ignore_open_reviews: true, approve_rest: true, ...extra });
}
const notes = async u => (await U[u].c('GET', '/api/notifications')).body.items;

test('setup', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', sample: { title: 'Radio Procedures', content: content('Use channel 1.') } });
  trn = (await A('GET', '/api/me')).body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('PUT', `/api/docs/${docId}/settings`, { visibility: 'department' });
  assert.equal((await A('POST', `/api/docs/${docId}/publish`, { baseline: true, ignore_open_reviews: true })).status, 200);
  viewerRole = (await db('roles').where({ key: 'viewer' }).first()).id;
  await person('val', 'Val Viewer', trn, 'viewer');
  await person('ed', 'Ed Editor', trn, 'editor');
  await person('otto', 'Otto Outside', null, null);
});

test('publishing can require chosen roles to acknowledge, with a due date', async () => {
  const before = (await db('doc_versions').where({ doc_id: docId })).length;
  const bad = await newVersion('Use channel 2.', { ack: { require: true } });
  assert.equal(bad.status, 400);
  assert.equal((await db('doc_versions').where({ doc_id: docId })).length, before, 'nothing published when the choice is incomplete');
  const opts = (await A('GET', `/api/docs/${docId}/ack-options`)).body;
  assert.ok(opts.roles.some(r => r.id === viewerRole && r.count === 1));
  assert.equal((await U.val.c('GET', `/api/docs/${docId}/ack-options`)).status, 403);
  const r = await A('POST', `/api/docs/${docId}/publish`, { ignore_open_reviews: true, approve_rest: true, ack: { require: true, roles: [viewerRole], due_on: '2099-01-31' } });
  assert.equal(r.status, 200); assert.equal(r.body.ack.people, 1); assert.equal(r.body.ack.due_on, '2099-01-31');
  const n = await notes('val');
  assert.ok(n.some(x => /Please confirm you’ve read Edition 1, Change 1 of “Radio Procedures” by 2099-01-31/.test(x.title) && /-ack-/.test(x.link)));
  assert.equal((await notes('ed')).filter(x => /confirm/.test(x.title)).length, 0);
  const dash = (await U.val.c('GET', '/api/dashboard')).body;
  const card = dash.cards.find(c => c.key === 'acks');
  assert.ok(card && card.items[0].title === 'Radio Procedures'); assert.equal(dash.caught_up, false);
});

test('acknowledging is recorded once and can’t be undone; only those asked can', async () => {
  const [m] = (await U.val.c('GET', '/api/acks/mine')).body;
  assert.equal(m.label, 'Edition 1, Change 1'); assert.equal(m.acked_at, null);
  assert.equal((await U.ed.c('POST', `/api/acks/${m.id}`, { confirm: true })).status, 404);
  assert.equal((await U.val.c('POST', `/api/acks/${m.id}`, {})).status, 400);
  const ok = await U.val.c('POST', `/api/acks/${m.id}`, { confirm: true });
  assert.equal(ok.status, 200); assert.ok(ok.body.acked_at);
  const again = await U.val.c('POST', `/api/acks/${m.id}`, { confirm: true });
  assert.equal(again.body.already, true); assert.equal(again.body.acked_at, ok.body.acked_at);
  assert.ok(!(await U.val.c('GET', '/api/dashboard')).body.cards.some(c => c.key === 'acks'));
  // the tracker and its CSV
  const t = (await A('GET', `/api/docs/${docId}/acks`)).body;
  assert.equal(t.reqs[0].done, 1); assert.equal(t.reqs[0].total, 1); assert.match(t.reqs[0].who, /Viewer/);
  assert.equal((await U.val.c('GET', `/api/docs/${docId}/acks`)).status, 403);
  const csv = (await A('GET', `/api/docs/${docId}/acks.csv`)).body;
  assert.match(csv, /Val Viewer,val,20\d\d-/);
  assert.ok((await A('GET', `/api/docs/${docId}`)).body.can.acks);
});

test('the whole department, reminders, and people who join later', async () => {
  const r = await newVersion('Use channel 3.', { ack: { require: true, all: true, due_on: '2099-02-01', onboard: true } });
  assert.equal(r.status, 200);
  const t = (await A('GET', `/api/docs/${docId}/acks`)).body;
  assert.equal(t.onboard, true);
  const names = t.reqs[0].people.map(p => p.name);
  assert.ok(names.includes('Val Viewer') && names.includes('Ed Editor')); assert.ok(!names.includes('Otto Outside'));
  // a reminder to those who haven't
  const rem = await A('POST', `/api/docs/${docId}/acks/${t.reqs[0].id}/remind`, {});
  assert.equal(rem.body.reminded, t.reqs[0].total);
  assert.ok((await notes('ed')).some(x => /^Reminder: please confirm/.test(x.title)));
  // overdue: one notice, once
  await db('ack_reqs').where({ id: t.reqs[0].id }).update({ due_on: '2020-01-01' });
  await peopleTick(); await peopleTick();
  assert.equal((await notes('ed')).filter(x => /^Overdue: please confirm/.test(x.title)).length, 1);
  // someone who joins later is asked, with their own two weeks
  await A('PUT', `/api/admin/depts/${trn}/members/${U.otto.id}`, { role: 'viewer' });
  await peopleTick();
  const mine = (await U.otto.c('GET', '/api/acks/mine')).body;
  assert.equal(mine.length, 1); assert.equal(mine[0].label, 'Edition 1, Change 2'); assert.ok(mine[0].due_on > '2020-01-01' && !mine[0].overdue);
  const p = (await A('GET', `/api/docs/${docId}/acks`)).body.reqs[0].people.find(x => x.name === 'Otto Outside');
  assert.equal(p.joined, true);
  // switching it off stops new asks
  await A('PUT', `/api/docs/${docId}/ack-onboard`, { on: false });
  const nina = await person('nina', 'Nina New', trn, 'viewer');
  await peopleTick();
  assert.equal((await nina.c('GET', '/api/acks/mine')).body.length, 0);
  assert.equal((await db('audit').where({ action: 'ack.done' })).length, 1);
});
