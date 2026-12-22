'use strict';
// RM-29 color themes: built-in themes, the theme everyone sees, saving and checking contrast.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-theme-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const { PT } = require('../server/theme.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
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
const A = client(), B = client(), anon = client();
const GOOD = { name: 'Blue', base: { primary: '#1d4f7a', dark: '#0f2a44', soft: '#9fb3c8', attention: '#d97706', tint: '#eaf1f8', text: '#222222' } };

test('built-in themes are readable, and BernCo uses the brand colors', () => {
  for (const t of PT.BUILTIN) assert.strictEqual(PT.check(PT.resolve(t)).length, 0, t.id);
  const r = PT.resolve(PT.BUILTIN.find(t => t.id === 'bernco'));
  assert.strictEqual(r.light.acc, '#285952'); assert.strictEqual(r.light.top, '#013942'); assert.strictEqual(r.light.line, '#96aa94');
  assert.strictEqual(r.light.att, '#e47756'); assert.strictEqual(r.light.attt, '#8a3a20'); assert.strictEqual(r.light.bg, '#f3f7f5');
  assert.strictEqual(r.dark.acc, '#96aa94'); assert.strictEqual(r.dark.bg, '#0f1d1f');
  // Worked-out themes reach AA on their own.
  assert.strictEqual(PT.check(PT.resolve(PT.clean(GOOD))).length, 0);
  assert.ok(PT.ratio('#ffffff', '#000000') > 20.9);
});

test('everyone gets BernCo until a site admin picks another', async () => {
  await A('POST', '/api/setup', { username: 'ada', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const t = (await anon('GET', '/api/theme')).body;
  assert.strictEqual(t.active, 'bernco'); assert.strictEqual(t.theme.name, 'BernCo'); assert.ok(t.theme.base.primary);
  const id = (await A('POST', '/api/admin/users', { username: 'bo', name: 'Bo Brown', password: 'password123' })).body.id;
  assert.ok(id);
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  assert.strictEqual((await B('GET', '/api/admin/themes')).status, 403);
  assert.strictEqual((await B('PUT', '/api/admin/theme', { id: 'neutral' })).status, 403);
  assert.strictEqual((await anon('GET', '/api/admin/themes')).status, 401);
});

test('site admins add, check, use, change and delete themes', async () => {
  const L = (await A('GET', '/api/admin/themes')).body;
  assert.deepStrictEqual(L.themes.map(t => t.id), ['bernco', 'neutral']);
  // Unreadable: light gray text on a white-ish page.
  const bad = await A('POST', '/api/admin/themes', { name: 'Faint', base: { ...GOOD.base, text: '#cccccc' }, over: { light: { ink: '#dddddd' } } });
  assert.strictEqual(bad.status, 400); assert.match(bad.body.error, /WCAG AA/); assert.match(bad.body.error, /Text on Page/);
  assert.strictEqual((await A('POST', '/api/admin/themes', { name: 'X', base: { primary: 'green' } })).status, 400);
  const id = (await A('POST', '/api/admin/themes', GOOD)).body.id;
  assert.ok(id);
  assert.strictEqual((await A('PUT', '/api/admin/theme', { id })).status, 200);
  let t = (await anon('GET', '/api/theme')).body;
  assert.strictEqual(t.active, id); assert.strictEqual(t.theme.name, 'Blue');
  assert.strictEqual((await A('PUT', `/api/admin/themes/${id}`, { ...GOOD, name: 'Navy', over: { light: { acc: '#0f2a44' } } })).status, 200);
  t = (await anon('GET', '/api/theme')).body;
  assert.strictEqual(t.theme.name, 'Navy'); assert.strictEqual(t.theme.over.light.acc, '#0f2a44');
  // A change that makes it unreadable is refused and the saved one stays.
  assert.strictEqual((await A('PUT', `/api/admin/themes/${id}`, { ...GOOD, over: { dark: { ink: '#222222' } } })).status, 400);
  assert.strictEqual((await anon('GET', '/api/theme')).body.theme.name, 'Navy');
  // Built-ins can only be copied.
  assert.strictEqual((await A('PUT', '/api/admin/themes/bernco', GOOD)).status, 400);
  assert.strictEqual((await A('DELETE', '/api/admin/themes/neutral')).status, 400);
  // Import is the same check.
  assert.strictEqual((await A('POST', '/api/admin/themes', { ...GOOD, name: 'Imported', imported: true })).status, 200);
  // Deleting the theme in use puts everyone back on BernCo.
  assert.strictEqual((await A('DELETE', `/api/admin/themes/${id}`)).body.active, 'bernco');
  t = (await anon('GET', '/api/theme')).body;
  assert.strictEqual(t.active, 'bernco');
  const log = await db('audit').whereIn('action', ['theme.add', 'theme.use', 'theme.edit', 'theme.delete', 'theme.import']).select('action');
  assert.strictEqual(log.length, 5);
});
