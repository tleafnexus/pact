'use strict';
// RM-44 In-app help: each person sees the guides, and the parts of guides, their permissions allow.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-help-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const { filter } = require('../server/help.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), V = client(), E = client(), D = client();

test('parts of a guide for some people only', () => {
  const body = 'Everyone.\n\n::: who=approve\nApprovers.\n:::\n\n::: who=people, site-admin\nAdmins.\n:::\nEnd.';
  assert.equal(filter(body, new Set(['everyone'])), 'Everyone.\n\nEnd.');
  assert.equal(filter(body, new Set(['everyone', 'site-admin'])), 'Everyone.\n\nAdmins.\n\nEnd.');
});

test('each person sees the guides their permissions allow', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const ecc = (await A('GET', '/api/me')).body.depts[0].id;
  const ids = {};
  for (const [u, f, l, role] of [['vi', 'Vi', 'Viewer', 'viewer'], ['ed', 'Ed', 'Editor', 'editor'], ['da', 'Dee', 'Admin', 'admin']]) {
    ids[u] = (await A('POST', '/api/admin/users', { username: u, first_name: f, last_name: l, password: 'password123' })).body.id;
    await A('PUT', `/api/admin/depts/${ecc}/members/${ids[u]}`, { role });
  }
  for (const [c, u] of [[V, 'vi'], [E, 'ed'], [D, 'da']]) await c('POST', '/api/login', { username: u, password: 'password123' });
  const keys = async c => (await c('GET', '/api/help')).body.map(g => g.key);
  assert.deepEqual(await keys(V), ['reading', 'reviewing', 'agreements']);
  assert.deepEqual(await keys(E), ['reading', 'editing', 'reviewing', 'memos', 'agreements']);
  assert.deepEqual(await keys(D), ['reading', 'editing', 'reviewing', 'approving', 'memos', 'agreements', 'admin', 'records']);
  const adm = async c => (await c('GET', '/api/help')).body.find(g => g.key === 'admin').body;
  assert.ok((await adm(D)).includes('People and roles') && !(await adm(D)).includes('Site (site admins)'), 'a department admin doesn’t see the site part');
  assert.ok((await adm(A)).includes('Site (site admins)'));
  const rev = async c => (await c('GET', '/api/help')).body.find(g => g.key === 'reviewing').body;
  assert.ok(!(await rev(V)).includes('Asking for a review') && (await rev(D)).includes('Asking for a review'));
  assert.ok(!(await keys(D)).includes('practice'), 'practice only for people with a role in a practice department');
  const tips = (await V('GET', '/api/help/tips')).body;
  assert.ok(tips['change-drafts'] && tips['send-section'] && tips.delegation);
  assert.equal((await client()('GET', '/api/help')).status, 401);
});

test('a local contact, set by a site admin, is public so the sign-in page and errors can show it', async () => {
  const s = (await A('GET', '/api/admin/settings')).body;
  assert.ok(JSON.stringify(s).includes('help_contact'));
  assert.equal((await A('PUT', '/api/admin/settings', { changes: { help_contact: 'Sam Ortiz, Dispatch, ext. 1234' } })).status, 200);
  const t = (await client()('GET', '/api/site-text')).body;
  assert.equal(t.help_contact, 'Sam Ortiz, Dispatch, ext. 1234');
});
