'use strict';
// RM-43 settings, not code: wording and periods kept by site admins, each with PACT's default and a reset.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-settings-'));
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
const A = client(), B = client(), X = client();
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

test('site settings: defaults, validation, effect, notice wording, reset and the log', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const dept = (await A('GET', '/api/me')).body.depts[0].id;
  const bid = (await A('POST', '/api/admin/users', { username: 'bo', name: 'Bo Reader', password: 'password123' })).body.id;
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  assert.deepEqual((await X('GET', '/api/site-text')).body, { org_name: 'Bernalillo County', app_subtitle: 'Policy Approval & Creation Tracker', signin_note: '', help_contact: '' });
  assert.equal((await B('GET', '/api/admin/settings')).status, 403);
  const defs = (await A('GET', '/api/admin/settings')).body.defs;
  assert.equal(defs.find(d => d.key === 'bin_days').value, 30); assert.ok(defs.some(d => d.key === 'notice.doc.published'));
  assert.equal((await A('PUT', '/api/admin/settings', { changes: { bin_days: 0 } })).status, 400);
  assert.equal((await A('PUT', '/api/admin/settings', { changes: { nope: 1 } })).status, 400);
  assert.equal((await A('PUT', '/api/admin/settings', { changes: { agreement_banner: '  ' } })).status, 400, 'can’t be empty');
  const r = await A('PUT', '/api/admin/settings', { changes: { bin_days: 45, signin_note: 'Authorized use only.', 'notice.doc.published': 'Published: {doc} ({dept})' } });
  assert.equal(r.status, 200); assert.deepEqual(Object.keys(r.body.changed).sort(), ['bin_days', 'notice.doc.published', 'signin_note']);
  assert.equal((await X('GET', '/api/site-text')).body.signin_note, 'Authorized use only.');
  assert.equal((await A('GET', '/api/me')).body.cfg.bin_days, 45);
  // the recycle bin follows it
  const tmp = (await A('POST', '/api/docs', { dept_id: dept, title: 'Scratch', type: 'other' })).body.id;
  const today = new Date().toLocaleDateString('en-CA');
  assert.equal((await A('DELETE', `/api/docs/${tmp}`, { confirm: 'Scratch' })).body.purge_on, addDays(today, 45));
  // a notice uses the site's wording ({default} is PACT's own)
  await A('PUT', '/api/admin/settings', { changes: { 'notice.role.changed': 'ECC records: {default}' } });
  await A('PUT', `/api/admin/depts/${dept}/members/${bid}`, { role: 'viewer' });
  const n = (await B('GET', '/api/notifications')).body.items;
  assert.equal(n[0].title, 'ECC records: Your role in ECC is now viewer');
  // reset
  await A('PUT', '/api/admin/settings', { changes: { bin_days: null } });
  assert.equal((await A('GET', '/api/admin/settings')).body.defs.find(d => d.key === 'bin_days').changed, false);
  const log = (await db('audit').where({ action: 'site.settings' }).select('detail')).map(x => JSON.parse(x.detail));
  assert.equal(log.length, 3); assert.equal(log[2].bin_days, '(PACT’s default)');
});
