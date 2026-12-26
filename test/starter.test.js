'use strict';
// RM-49.2/49.3/49.4: a new install is neutral, first-run setup, starter packs in and out.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-starter-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json() };
}; };
const A = client(), B = client(), X = client();
const PACK = { format: 'pact-starter-pack', format_version: 1, name: 'Example County setup', org_name: 'Example County', help_contact: 'Records office',
  theme: { name: 'Example blue', base: { primary: '#1d4f7a', dark: '#0f2a44', soft: '#9fb3c8', attention: '#d97706', tint: '#eaf1f8', text: '#222222' } },
  header_default: { accent: '#1d4f7a' }, unions: [{ name: 'Office Staff Association', code: '202' }, { name: 'Office Staff Association', code: 'dup' }],
  doc_types: [{ key: 'bulletin', name: 'Bulletin' }],
  retention_rules: [{ name: 'Policies and procedures', ref: 'Example schedule 1.1', permanent: true, trigger: 'obsolete', action: 'transfer', after_years: 1, doc_types: ['sop', 'policy'], memos: true }],
  records: { leads: [60], release_reasons: ['Personal information'] } };

test('a new install is neutral and asks for the rest of setup', async () => {
  assert.equal((await X('GET', '/api/theme')).body.active, 'neutral');
  assert.equal((await db('unions')).length, 0); assert.equal((await db('retention_rules')).length, 0);
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', org_name: 'Example County' });
  assert.equal((await X('GET', '/api/site-text')).body.org_name, 'Example County');
  const me = (await A('GET', '/api/me')).body; assert.equal(me.first_run, true);
  assert.ok((await A('GET', '/api/admin/attention')).body.items.some(i => i.kind === 'records-rules'), 'reminded until there’s a rule');
  const F = (await A('GET', '/api/admin/first-run')).body; assert.equal(F.rules, 0); assert.equal(F.theme, 'neutral');
  await A('POST', '/api/admin/users', { username: 'bo', first_name: 'Bo', last_name: 'Reader', password: 'password123' });
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  assert.equal((await B('GET', '/api/me')).body.first_run, false);
  assert.equal((await B('POST', '/api/admin/starter-pack', { pack: PACK })).status, 403);
});

test('a starter pack: preview, import (adds, never deletes), export round trip', async () => {
  assert.equal((await A('POST', '/api/admin/starter-pack', { pack: { format: 'other' } })).status, 400);
  assert.equal((await A('POST', '/api/admin/starter-pack', { pack: { ...PACK, format_version: 2 } })).status, 400);
  assert.equal((await A('POST', '/api/admin/starter-pack', { pack: { ...PACK, theme: { name: 'Faint', base: { ...PACK.theme.base, text: '#eeeeee', primary: '#eeeeee' } } } })).status, 400, 'unreadable theme refused');
  const pv = (await A('POST', '/api/admin/starter-pack', { pack: PACK })).body.changes;
  assert.ok(pv.some(c => /Organization name/.test(c)) === false, 'already set to the same name');
  assert.ok(pv.some(c => /1 union: Office Staff Association \(202\)/.test(c)));
  assert.equal((await db('unions')).length, 0, 'a preview changes nothing');
  const r = await A('POST', '/api/admin/starter-pack', { pack: PACK, apply: true }); assert.equal(r.status, 200);
  assert.equal((await X('GET', '/api/theme')).body.theme.name, 'Example blue');
  assert.equal((await db('unions')).length, 1);
  const rule = await db('retention_rules').first(); assert.equal(rule.ref, 'Example schedule 1.1');
  assert.equal((await db('doc_types').where({ key: 'sop' }).first()).retention_rule_id, rule.id);
  assert.equal((await db('doc_types').where({ key: 'bulletin' }).first()).name, 'Bulletin');
  const S = (await A('GET', '/api/records/settings')).body.settings; assert.equal(S.memo_rule_id, rule.id); assert.deepEqual(S.leads, [60]);
  assert.ok(!(await A('GET', '/api/admin/attention')).body.items.some(i => i.kind === 'records-rules'), 'no reminder once there’s a rule');
  // importing again adds nothing new
  assert.deepEqual((await A('POST', '/api/admin/starter-pack', { pack: { ...PACK, theme: undefined, header_default: undefined, records: undefined, help_contact: undefined } })).body.changes, []);
  // export, then import into the same site: still nothing to add
  const ex = (await A('GET', '/api/admin/starter-pack')).body;
  assert.equal(ex.format, 'pact-starter-pack'); assert.equal(ex.org_name, 'Example County'); assert.deepEqual(ex.unions, [{ name: 'Office Staff Association', code: '202' }]);
  assert.deepEqual(ex.retention_rules[0].doc_types.sort(), ['policy', 'sop']); assert.equal(ex.retention_rules[0].memos, true);
  assert.equal((await A('POST', '/api/admin/first-run/done')).status, 200);
  assert.equal((await A('GET', '/api/me')).body.first_run, false);
});
