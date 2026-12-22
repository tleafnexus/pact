'use strict';
// RM-47 first and last name, and a preferred name for everyday use.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-names-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const NM = require('../server/names.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), M = client();

test('splitting one name: at the last space, with the odd ones flagged', () => {
  assert.deepEqual(NM.split('Tyler Leaf'), { first: 'Tyler', last: 'Leaf', check: '' });
  assert.equal(NM.split('Mary Jane Cordova').first, 'Mary Jane'); assert.match(NM.split('Mary Jane Cordova').check, /More than two words/);
  assert.match(NM.split('Sam Smith Jr.').check, /suffix/);
  assert.deepEqual(NM.split('Leaf, Tyler'), { first: 'Tyler', last: 'Leaf', check: '' });
  assert.match(NM.split('Cher').check, /Only one word/);
  assert.equal(NM.shown({ name: 'Mary Jane Cordova', preferred_name: 'MJ', last_name: 'Cordova' }), 'MJ Cordova');
  assert.equal(NM.greet({ name: 'Mary Jane Cordova', first_name: 'Mary Jane' }), 'Mary Jane');
});

test('accounts take first and last names; a preferred name is the person’s own, official names stay legal', async () => {
  assert.equal((await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: '', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' })).status, 400);
  assert.equal((await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Zane', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' })).status, 200);
  assert.equal((await A('POST', '/api/admin/users', { username: 'cher', name: 'Cher', password: 'password123' })).status, 400, 'both names needed');
  const mj = (await A('POST', '/api/admin/users', { username: 'mj', first_name: 'Mary Jane', last_name: 'Cordova', password: 'password123' })).body.id;
  await A('POST', '/api/admin/users', { username: 'bo', name: 'Bo Brown', password: 'password123' });
  let users = (await A('GET', '/api/admin/users')).body;
  assert.deepEqual(users.map(u => u.last_name), ['Brown', 'Cordova', 'Zane'], 'sorted by last name');
  assert.equal(users[1].name, 'Mary Jane Cordova');
  await M('POST', '/api/login', { username: 'mj', password: 'password123' });
  assert.equal((await M('PUT', '/api/me/name', { preferred_name: 'MJ' })).body.shown, 'MJ Cordova');
  const me = (await M('GET', '/api/me')).body.user;
  assert.equal(me.shown, 'MJ Cordova'); assert.equal(me.name, 'Mary Jane Cordova', 'the legal name is unchanged');
  assert.equal((await A('GET', '/api/people')).body.find(p => p.id === mj).shown, 'MJ Cordova');
  assert.equal((await A('PUT', `/api/admin/users/${mj}`, { preferred_name: '' })).status, 200, 'an admin can clear it');
  assert.equal((await M('GET', '/api/me')).body.user.shown, 'Mary Jane Cordova');
  // a name fixed by an admin clears the check flag
  await db('users').where({ id: mj }).update({ name_check: 'More than two words: check where the first name ends.' });
  await A('PUT', `/api/admin/users/${mj}`, { first_name: 'Mary Jane', last_name: 'Cordova' });
  assert.equal((await db('users').where({ id: mj }).first()).name_check, null);
  const acts = (await db('audit').select('action')).map(a => a.action);
  assert.ok(acts.includes('user.preferred'));
});
