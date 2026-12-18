'use strict';
// RM-23 permissions and custom roles, starting from a database made before them (the upgrade).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-roles-'));
const { app } = require('../server/index.js');
const { db, migrate, migrationNames } = require('../server/db.js');
const auth = require('../server/auth.js');
const N = require('../server/notify.js');
const { PRESETS } = require('../server/perms.js');
let server, base;
const ID = {};
const now = new Date().toISOString();

// An older PACT: the ladder of roles, a group holding a role, a document approver from RM-21.
before(async () => {
  await migrate(migrationNames().indexOf('permissionsAndRoles')); // the database as it was before RM-23
  const [trn] = (await db('departments').insert({ code: 'TRN', name: 'Training', created_at: now }).returning('id')).map(r => r.id ?? r);
  const [ops] = (await db('departments').insert({ code: 'OPS', name: 'Operations', created_at: now }).returning('id')).map(r => r.id ?? r);
  ID.trn = trn; ID.ops = ops;
  const user = async (username, name, extra) => { const [id] = (await db('users').insert({ username, name, pass_hash: auth.hashPassword('password1234'), created_at: now, ...(extra || {}) }).returning('id')).map(r => r.id ?? r); ID[username] = id; return id; };
  await user('admin', 'Ada Admin', { is_admin: true });
  for (const [u, n, d, r] of [['adam', 'Adam DeptAdmin', trn, 'admin'], ['dora', 'Dora Approver', trn, 'approver'], ['ella', 'Ella Editor', trn, 'editor'], ['vic', 'Vic Viewer', trn, 'viewer'], ['val', 'Val Viewer', trn, 'viewer'], ['olga', 'Olga Ops', ops, 'viewer']]) {
    await user(u, n); await db('memberships').insert({ user_id: ID[u], dept_id: d, role: r });
  }
  const [g] = (await db('pact_groups').insert({ name: 'Supers', dept_id: trn, created_at: now }).returning('id')).map(r => r.id ?? r);
  ID.group = g;
  await db('group_members').insert({ group_id: g, user_id: ID.olga });
  await db('group_roles').insert({ group_id: g, dept_id: trn, role: 'editor' });
  const draft = { meta: {}, refs: [], secs: [{ id: 's1', title: 'One', subs: [{ id: 'u1', title: 'First', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text: 'Hello.', items: [] }] }] }] };
  const [doc] = (await db('docs').insert({ dept_id: trn, title: 'Training Guide', type: 'training', visibility: 'department', draft: JSON.stringify(draft), header: '{}', created_by: ID.adam, created_at: now }).returning('id')).map(r => r.id ?? r);
  ID.doc = doc;
  await db('doc_people').insert({ doc_id: doc, user_id: ID.olga, role: 'approver', added_at: now });
  // RM-20.2: "Next review due" came on by default; one document had it turned on by a person
  await db('docs').where({ id: doc }).update({ header: JSON.stringify({ layout: 'classic', coverDue: true }) });
  const [d2] = (await db('docs').insert({ dept_id: trn, title: 'Chosen', type: 'sop', visibility: 'all', draft: JSON.stringify(draft), header: JSON.stringify({ coverDue: true }), created_by: ID.adam, created_at: now }).returning('id')).map(r => r.id ?? r);
  ID.doc2 = d2;
  await db('audit').insert({ at: now, user_id: ID.adam, dept_id: trn, action: 'doc.header', target: `doc:${d2}`, detail: JSON.stringify({ changes: [{ key: 'coverDue', from: false, to: true }] }) });
  await db('settings').insert({ key: 'header_default', value: JSON.stringify({ accent: '#123456', coverDue: true }), updated_at: now });
  await migrate(); // the upgrade
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  N.setTestTransport({ sendMail: async () => ({}) });
});
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });

const C = {};
function client() {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
async function as(u) { if (!C[u]) { C[u] = client(); await C[u]('POST', '/api/login', { username: u, password: 'password1234' }); } return C[u]; }
const role = async key => (await db('roles').where({ key }).first()).id;
const doc = async u => (await (await as(u))('GET', `/api/docs/${ID.doc}`)).body;
const notes = async u => (await (await as(u))('GET', '/api/notifications')).body.items;

test('RM-23.2: on upgrade, everyone keeps exactly what they had, through the built-in roles', async () => {
  const keys = (await db('roles').where({ builtin: true }).orderBy('id')).map(r => r.key);
  assert.deepEqual(keys, ['viewer', 'editor', 'approver', 'access', 'admin']);
  for (const [u, k] of [['adam', 'admin'], ['dora', 'approver'], ['ella', 'editor'], ['vic', 'viewer']]) {
    const mr = await db('member_roles').where({ user_id: ID[u], dept_id: ID.trn });
    assert.deepEqual(mr.map(m => m.role_id), [await role(k)], u);
    const me = (await (await as(u))('GET', '/api/me')).body.depts.find(d => d.code === 'TRN');
    assert.deepEqual(me.perms.sort(), [...PRESETS.find(p => p.key === k).perms].sort(), `${u}'s permissions are the preset's`);
    assert.equal(me.role, k); assert.deepEqual(me.roles.map(r => r.key), [k]);
  }
  assert.equal((await db('group_roles').where({ group_id: ID.group }).first()).role_id, await role('editor'), 'the group’s role too');
  const dp = await db('doc_people').where({ doc_id: ID.doc }).first();
  assert.equal(dp.role, 'role'); assert.equal(dp.role_id, await role('approver'), 'and the RM-21 document approver');
  // what each can do is what they could do before
  const a = await doc('adam'), d = await doc('dora'), e = await doc('ella'), o = await doc('olga');
  assert.deepEqual([a.can.delete, a.can.approve, a.can.edit], [true, true, true]);
  assert.deepEqual([d.can.delete, d.can.approve, d.can.edit, d.can_header, d.can.settings], [false, true, true, true, true]);
  assert.deepEqual([e.can.approve, e.can.edit, e.can.reviews, e.can.suggestions, e.can_header], [false, true, false, true, false]);
  assert.equal((await (await as('vic'))('GET', `/api/docs/${ID.doc}`)).status, 404, 'a viewer can’t see a document that isn’t published, as before');
  assert.deepEqual([o.can.edit, o.can.approve], [true, true], 'Olga: editor through the group, approver of this document');
  assert.equal((await (await as('ella'))('GET', '/api/admin/users')).status, 403, 'editors still can’t manage people');
  assert.equal((await (await as('adam'))('GET', '/api/admin/users')).status, 200);
});

let tapp;
test('RM-23.3: custom roles: department admins for their department, site admins county-wide; never beyond their own permissions', async () => {
  const A = await as('admin'), D = await as('adam');
  assert.equal((await (await as('dora'))('POST', '/api/roles', { name: 'Training approver', dept_id: ID.trn, perms: ['read', 'approve'] })).status, 403, 'approvers don’t manage roles');
  assert.equal((await D('POST', '/api/roles', { name: 'County thing', perms: ['read'] })).status, 403, 'county-wide roles are for site admins');
  assert.equal((await D('POST', '/api/roles', { name: 'Approver', dept_id: ID.trn, perms: ['read'] })).status, 409, 'names are unique');
  const r = await D('POST', '/api/roles', { name: 'Training approver', description: 'Approves training material; doesn’t edit it.', dept_id: ID.trn, perms: ['read', 'read_restricted', 'reviews', 'approve', 'bogus'] });
  assert.equal(r.status, 200, JSON.stringify(r.body)); tapp = r.body.id;
  assert.equal((await A('POST', '/api/roles', { name: 'Records clerk', perms: ['read', 'memo_write'] })).status, 200, 'a county-wide role');
  const L = (await D('GET', `/api/roles?dept=${ID.trn}`)).body;
  assert.deepEqual(L.roles.map(x => x.name), ['Viewer', 'Editor', 'Approver', 'Access manager', 'Department admin', 'Records clerk', 'Training approver']);
  const t = L.roles.find(x => x.id === tapp);
  assert.deepEqual(t.perms, ['read', 'read_restricted', 'reviews', 'approve']); assert.equal(t.scope, 'department'); assert.equal(t.can_edit, true);
  assert.deepEqual(L.roles.find(x => x.key === 'approver').holders.map(h => h.name), ['Dora Approver']);
  assert.deepEqual(L.roles.find(x => x.key === 'editor').holders.map(h => h.name), ['Ella Editor', 'Supers'], 'people and groups');
  assert.equal((await (await as('olga'))('GET', `/api/roles?dept=${ID.ops}`)).status, 200, 'members see their department’s roles');
  assert.equal((await (await as('olga'))('GET', `/api/roles?dept=${ID.trn}`)).body.roles.length, 7, 'and a group membership counts');
  assert.equal((await db('roles').where({ name: 'Training approver' }).first()).dept_id, ID.trn);
  // not usable in another department
  assert.equal((await A('PUT', `/api/admin/depts/${ID.ops}/members/${ID.olga}/roles`, { role_ids: [tapp] })).status, 400);
});

test('RM-23.4: several roles in one department; permissions are everything they give', async () => {
  const D = await as('adam');
  const r = await D('PUT', `/api/admin/depts/${ID.trn}/members/${ID.vic}/roles`, { role_ids: [await role('viewer'), tapp] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match((await notes('vic'))[0].title, /Your roles in TRN are now Viewer, Training approver/);
  const v = await doc('vic');
  assert.equal(v.view, 'draft', 'approving means reading drafts'); assert.equal(v.can.approve, true); assert.equal(v.can.edit, false); assert.equal(v.can.assign, true);
  assert.equal(v.can_header, false); assert.equal(v.can.settings, false);
  // an approval chain counts anyone holding Approve and publish for the document
  assert.equal((await D('PUT', `/api/docs/${ID.doc}/chain`, { mode: 'order', steps: [ID.vic, ID.dora] })).status, 200);
  assert.equal((await D('PUT', `/api/docs/${ID.doc}/chain`, { mode: 'order', steps: [ID.ella] })).status, 400, 'an editor isn’t an approver');
  await D('PUT', `/api/docs/${ID.doc}/chain`, { steps: [] });
  const me = (await (await as('vic'))('GET', '/api/me')).body.depts.find(d => d.code === 'TRN');
  assert.deepEqual(me.roles.map(x => x.name).sort(), ['Training approver', 'Viewer']); assert.ok(me.perms.includes('approve'));
  const log = (await (await as('admin'))('GET', '/api/audit')).body.find(a => a.action === 'role.change');
  assert.match(log.detail, /"roles":\["Viewer","Training approver"\],"added":\["Training approver"\]/);
});

test('RM-23.5: safeguards: within your own permissions, not your own roles, always someone with People and access', async () => {
  const D = await as('adam');
  // Ella becomes Editor plus Access manager
  assert.equal((await D('PUT', `/api/admin/depts/${ID.trn}/members/${ID.ella}/roles`, { role_ids: [await role('editor'), await role('access')] })).status, 200);
  const E = await as('ella');
  assert.equal((await E('GET', '/api/admin/users')).status, 200, 'People and access opens the admin pages');
  const over = await E('PUT', `/api/admin/depts/${ID.trn}/members/${ID.val}/roles`, { role_ids: [tapp] });
  assert.equal(over.status, 403); assert.match(over.body.error, /can’t give “Training approver”: it includes .*publish/);
  assert.equal((await E('PUT', `/api/admin/depts/${ID.trn}/members/${ID.val}/roles`, { role_ids: [await role('editor')] })).status, 200, 'within her own permissions');
  assert.equal((await E('PUT', `/api/admin/depts/${ID.trn}/members/${ID.vic}/roles`, { role_ids: [await role('viewer')] })).status, 403, 'nor take away a role beyond them');
  const self = await E('PUT', `/api/admin/depts/${ID.trn}/members/${ID.ella}/roles`, { role_ids: [await role('editor')] });
  assert.equal(self.status, 400); assert.match(self.body.error, /can’t change your own roles/);
  assert.equal((await E('POST', '/api/roles', { name: 'Sneaky', dept_id: ID.trn, perms: ['read', 'approve'] })).status, 403, 'nor create a role beyond them');
  const mw = await E('POST', '/api/roles', { name: 'Memo writer', dept_id: ID.trn, perms: ['read', 'memo_write'] });
  assert.equal(mw.status, 200);
  assert.equal((await E('PUT', `/api/roles/${tapp}`, { perms: ['read'] })).status, 403, 'nor edit one beyond them');
  // the last person with People and access in a department can't lose it
  const A = await as('admin');
  assert.equal((await A('PUT', `/api/admin/depts/${ID.trn}/members/${ID.ella}/roles`, { role_ids: [await role('editor')] })).status, 200, 'Adam still has it');
  const last = await A('PUT', `/api/admin/depts/${ID.trn}/members/${ID.adam}/roles`, { role_ids: [await role('approver')] });
  assert.equal(last.status, 409); assert.match(last.body.error, /last person in the department with People and access/);
  assert.equal((await A('PUT', `/api/admin/depts/${ID.trn}/members/${ID.adam}`, { role: null })).status, 409, 'nor be removed');
  // a role taking People and access away from its only holders is refused too
  const keeper = await A('POST', '/api/roles', { name: 'Office manager', dept_id: ID.ops, perms: ['read', 'people'] });
  await A('PUT', `/api/admin/depts/${ID.ops}/members/${ID.olga}/roles`, { role_ids: [keeper.body.id] });
  const strip = await A('PUT', `/api/roles/${keeper.body.id}`, { perms: ['read'], confirm: true });
  assert.equal(strip.status, 409); assert.match(strip.body.error, /nobody who has it/);
});

test('RM-23.3: changing a role in use needs a confirmation listing who holds it; built-in roles stay as they are', async () => {
  const D = await as('adam');
  const ask = await D('PUT', `/api/roles/${tapp}`, { perms: ['read', 'read_restricted', 'reviews', 'approve', 'edit'] });
  assert.equal(ask.status, 409); assert.equal(ask.body.confirm, true); assert.deepEqual(ask.body.holders, ['Vic Viewer (TRN)']);
  assert.equal((await doc('vic')).can.edit, false, 'nothing changed yet');
  assert.equal((await D('PUT', `/api/roles/${tapp}`, { perms: ['read', 'read_restricted', 'reviews', 'approve', 'edit'], confirm: true })).status, 200);
  assert.equal((await doc('vic')).can.edit, true, 'applies to everyone who holds it');
  const n = (await notes('vic'))[0];
  assert.match(n.title, /changed the role “Training approver”, which you hold/); assert.match(n.body, /now also lets you: edit drafts/);
  assert.equal((await D('PUT', `/api/roles/${tapp}`, { name: 'Training reviewer' })).status, 200, 'a rename needs no confirmation');
  const bi = await role('approver');
  assert.equal((await (await as('admin'))('PUT', `/api/roles/${bi}`, { perms: ['read'] })).status, 400);
  assert.equal((await (await as('admin'))('DELETE', `/api/roles/${bi}`)).status, 400);
  assert.equal((await D('DELETE', `/api/roles/${tapp}`)).status, 409, 'in use');
  await D('PUT', `/api/admin/depts/${ID.trn}/members/${ID.vic}/roles`, { role_ids: [await role('viewer')] });
  assert.equal((await D('DELETE', `/api/roles/${tapp}`)).status, 200);
  const acts = (await (await as('admin'))('GET', '/api/audit')).body.map(a => a.action);
  for (const a of ['role.create', 'role.edit', 'role.delete', 'role.change']) assert.ok(acts.includes(a), a);
});

test('RM-23.7: document roles and groups take any role; delegation hands over Approve and publish only', async () => {
  const Dr = await as('dora'), D = await as('adam');
  const mw = (await db('roles').where({ name: 'Memo writer' }).first()).id;
  const p = await Dr('POST', `/api/docs/${ID.doc}/people`, { role: 'role', role_id: mw, user_id: ID.val });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.match((await notes('val'))[0].title, /made you a Memo writer of “Training Guide”/);
  const da = await Dr('POST', `/api/docs/${ID.doc}/people`, { role: 'role', role_id: await role('admin'), user_id: ID.vic });
  assert.equal(da.status, 403, 'an approver can’t give Department admin'); assert.match(da.body.error, /delete and restore/i);
  assert.equal((await D('POST', `/api/docs/${ID.doc}/people`, { role: 'role', role_id: await role('admin'), user_id: ID.vic })).status, 200, 'a department admin can');
  assert.equal((await doc('vic')).can.delete, true);
  const opts = (await Dr('GET', `/api/roles?doc=${ID.doc}`)).body.roles;
  assert.equal(opts.find(r => r.key === 'admin').can_give, false); assert.equal(opts.find(r => r.key === 'approver').can_give, true);
  // a group can hold a custom role
  assert.equal((await D('PUT', `/api/groups/${ID.group}/roles/${ID.trn}`, { role_id: mw })).status, 200);
  const o = await doc('olga');
  assert.equal(o.can.memos, true); assert.equal(o.can.approve, true, 'still approver of this document'); assert.equal(o.can.edit, true, 'the document role includes editing');
  // delegation: a viewer covering for Dora can approve and publish, but not edit, review or change settings
  const t = new Date(), day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  await D('PUT', `/api/admin/depts/${ID.trn}/members/${ID.val}/roles`, { role_ids: [await role('viewer')] });
  await (await as('admin'))('DELETE', `/api/doc-people/${p.body.id}`);
  assert.equal((await Dr('POST', '/api/delegations', { scope: 'dept', dept_id: ID.trn, delegate_id: ID.val, starts_on: day, ends_on: day })).status, 200);
  const v = await doc('val');
  assert.equal(v.can.approve, true); assert.equal(v.can.edit, false); assert.equal(v.can.assign, false); assert.equal(v.can.settings, false); assert.equal(v.can.memo_decide, false);
  assert.equal(v.can.acting_for, 'Dora Approver');
});

test('RM-23.6: who has access shows each permission and what gives it; access requests go to People and access too', async () => {
  const A = await as('admin');
  const p = (await A('GET', `/api/admin/access?user=${ID.olga}`)).body;
  assert.deepEqual(p.depts.map(d => [d.dept, d.role, d.via]).sort(), [['OPS', 'Office manager', 'direct'], ['TRN', 'Memo writer', 'group “Supers”']]);
  assert.deepEqual(p.perms.TRN.memo_write, ['Memo writer, through group “Supers”']);
  const d = (await A('GET', `/api/admin/access?doc=${ID.doc}`)).body;
  const val = d.people.find(x => x.username === 'val');
  assert.deepEqual(val.perms.find(x => x.perm === 'approve').from, ['delegated by Dora Approver']);
  // a read-access request to TRN reaches its approvers (the department's setting) and its people managers
  const O = await as('olga');
  await O('POST', '/api/requests', { dept_id: ID.trn, reason: 'Union steward' });
  assert.ok((await notes('dora')).some(n => n.kind === 'access.requested'));
  assert.ok((await notes('adam')).some(n => n.kind === 'access.requested'));
  assert.equal((await (await as('ella'))('GET', '/api/requests')).body.length, 0, 'an editor doesn’t decide them');
});

test('RM-20.2: on upgrade, “Next review due” on the cover is off unless someone turned it on', async () => {
  assert.equal(JSON.parse((await db('docs').where({ id: ID.doc }).first()).header).coverDue, undefined, 'came on by default: now off');
  assert.equal(JSON.parse((await db('docs').where({ id: ID.doc2 }).first()).header).coverDue, true, 'turned on by a person: stays');
  const c = JSON.parse((await db('settings').where({ key: 'header_default' }).first()).value);
  assert.equal(c.coverDue, undefined); assert.equal(c.accent, '#123456', 'the rest of the county default stays');
  const r = await (await as('adam'))('POST', '/api/docs', { dept_id: ID.trn, title: 'New one', type: 'sop' });
  assert.equal(JSON.parse((await db('docs').where({ id: r.body.id }).first()).header).coverDue, false, 'new documents start with it off');
});

test('RM-24: Needs attention lists what waits in the departments you look after; My access shows your own access', async () => {
  const items = (await (await as('adam'))('GET', '/api/admin/attention')).body.items;
  const req = items.find(x => x.kind === 'requests');
  assert.equal(req.dept, 'TRN'); assert.equal(req.count, 1); assert.equal(req.link, '#admin/people/requests');
  // a person turned off leaves a place to hand over
  await db('doc_people').where({ doc_id: ID.doc, user_id: ID.vic }).update({ flag: 'inactive', flagged_at: now });
  const fl = (await (await as('adam'))('GET', '/api/admin/attention')).body.items.find(x => x.kind === 'flags');
  assert.equal(fl.link, `#doc-${ID.doc}-people`); assert.match(fl.text, /Training Guide/);
  assert.ok(!(await (await as('olga'))('GET', '/api/admin/attention')).body.items.length, 'nothing for someone who manages nothing');
  assert.ok(!(await (await as('admin'))('GET', '/api/admin/attention')).body.items.some(x => x.kind === 'backup'), 'no backup has run in a test, so nothing to report');
  const me = (await (await as('olga'))('GET', '/api/me/access')).body;
  assert.deepEqual(me.depts.map(d => [d.dept, d.role]).sort(), [['OPS', 'Office manager'], ['TRN', 'Memo writer']]);
  assert.deepEqual(me.pending.map(p => p.code), ['TRN']);
  assert.ok(me.docs.some(d => d.title === 'Training Guide' && d.label === 'Approver'));
});
