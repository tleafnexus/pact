'use strict';
// RM-49.8: registration through Countersign, to its connection standard version 1.
// test/countersign/sample-keys.json is a copy of Countersign's test/sample-keys.json. Its test keys
// t1 and t2 are used only here and never ship.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-reg-'));
const SAMPLES = JSON.parse(fs.readFileSync(path.join(__dirname, 'countersign', 'sample-keys.json'), 'utf8'));
const R = require('../server/registration.js');

test('every sample key gives the expected result', () => {
  assert.equal(SAMPLES.samples.length, 19);
  for (const s of SAMPLES.samples) {
    const c = R.check(s.key, { keys: SAMPLES.public_keys, today: '2026-12-26' });
    assert.equal(c.ok, s.valid, s.name);
    if (s.valid) assert.equal(c.expired, s.expired, s.name + ' (expired)');
    else assert.equal(c.reason, s.reason, s.name + ' (reason)');
  }
});
test('the shipped key list is Countersign’s, never a test key', () => {
  assert.deepEqual(Object.keys(R.PUBLIC_KEYS), ['k1', 'k2']);
  for (const k of Object.values(SAMPLES.public_keys)) assert.ok(!Object.values(R.PUBLIC_KEYS).includes(k));
  assert.equal(R.check(SAMPLES.samples[0].key).reason, 'version', 'a test-signed key isn’t accepted by a real copy');
  assert.equal(R.check('PACT1.abc.def').message, 'This key isn’t valid. Copy the whole key and try again.');
});
test('an updated key is installed only under the standard’s conditions', () => {
  // keys signed here with a throwaway pair, to try each condition
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).slice(-32).toString('base64url'), keys = { z1: raw };
  const mk = p => { const pl = Buffer.from(JSON.stringify({ v: 1, product: 'pact', kid: 'z1', id: 'R-0009', entity: 'Example', contact: 'A. Sample', issued: '2027-01-01', ...p })).toString('base64url');
    return R.check(`PACT1.${pl}.${crypto.sign(null, Buffer.from('PACT1.' + pl), privateKey).toString('base64url')}`, { keys, today: '2027-02-01' }); };
  const reg = mk({ kind: 'registered' }), sup = mk({ kind: 'supporter' }), life = mk({ kind: 'lifetime' });
  assert.ok(reg.ok && sup.ok && life.ok);
  assert.ok(R.mayUpdate(reg, sup)); assert.ok(!R.mayUpdate(sup, reg)); assert.ok(!R.mayUpdate(life, sup));
  assert.ok(!R.mayUpdate(reg, mk({ kind: 'registered', id: 'R-0010' })), 'another registration');
  assert.ok(!R.mayUpdate(reg, mk({ kind: 'registered', expires: '2030-01-01' })), 'no end date added');
  const t1 = mk({ kind: 'registered', expires: '2028-01-01' });
  assert.ok(R.mayUpdate(t1, mk({ kind: 'registered', expires: '2029-01-01' })), 'later is fine');
  assert.ok(!R.mayUpdate(t1, mk({ kind: 'registered', expires: '2027-06-01' })), 'never earlier');
});

/* ----- online: a stand-in for Countersign on this machine ----- */
let server, base, cs, csPort, seen = [];
const ANSWERS = {};
before(async () => {
  cs = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { const body = JSON.parse(b || '{}'); seen.push({ path: req.url, body });
    const a = (ANSWERS[req.url] || (() => [500, {}]))(body); res.writeHead(a[0], { 'Content-Type': 'application/json' }); res.end(JSON.stringify(a[1])); }); });
  await new Promise(r => cs.listen(0, r)); csPort = cs.address().port; process.env.PACT_COUNTERSIGN_URL = `http://127.0.0.1:${csPort}`;
  const { app, migrate } = require('../server/index.js');
  await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.closeAllConnections(); server.close(); cs.close(); await require('../server/db.js').db.destroy(); delete process.env.PACT_COUNTERSIGN_URL; });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json() };
}; };
const A = client(), B = client();

test('online registration, pickup and updates; nothing ever blocks PACT', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications', org_name: 'Example County' });
  await A('POST', '/api/admin/users', { username: 'bo', first_name: 'Bo', last_name: 'Reader', password: 'password123' });
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  assert.equal((await B('GET', '/api/admin/registration')).status, 403);
  let me = (await A('GET', '/api/me')).body;
  assert.ok(me.reg_note, 'the reminder shows for an unregistered site'); assert.equal((await B('GET', '/api/me')).body.reg_note, null, 'never for other users');
  // pasting a damaged key: refused, nothing installed
  assert.equal((await A('POST', '/api/admin/registration/key', { key: 'PACT1.nope.nope' })).status, 400);
  // dismissing hides the reminder for 90 days
  assert.equal((await A('POST', '/api/admin/registration/dismiss')).status, 200);
  assert.equal((await A('GET', '/api/me')).body.reg_note, null);
  // the form goes to Countersign with a pickup code that's never shown
  ANSWERS['/api/v1/registrations'] = b => b.email ? [202, {}] : [400, { error: 'Email needed', fields: ['email'] }];
  const reg = await A('POST', '/api/admin/registration/register', { entity: 'Example County', contact: 'A. Sample', email: 'a.sample@example.gov', employer_type: 'public' });
  assert.equal(reg.status, 200);
  const sent = seen.find(x => x.path === '/api/v1/registrations').body;
  assert.equal(sent.product, 'pact'); assert.match(sent.pickup_code, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(reg.body).includes(sent.pickup_code) && !JSON.stringify((await A('GET', '/api/admin/registration')).body).includes(sent.pickup_code));
  const log = await require('../server/db.js').db('audit').select('detail', 'target');
  assert.ok(!JSON.stringify(log).includes(sent.pickup_code), 'never logged');
  // pending, then a key that isn't valid for this copy (signed with a test key): kept out
  ANSWERS['/api/v1/registrations/pickup'] = () => [200, { status: 'pending' }];
  assert.equal((await A('POST', '/api/admin/registration/pickup')).body.status, 'pending');
  ANSWERS['/api/v1/registrations/pickup'] = () => [200, { status: 'ready', key: SAMPLES.samples[0].key }];
  assert.equal((await A('POST', '/api/admin/registration/pickup')).body.status, 'invalid');
  assert.equal((await A('GET', '/api/admin/registration')).body.registered, null);
  // Countersign down: a clear message, nothing removed
  ANSWERS['/api/v1/registrations'] = () => [503, {}];
  const down = await A('POST', '/api/admin/registration/register', { entity: 'X', contact: 'Y', email: 'z@example.gov' });
  assert.equal(down.status, 503); assert.match(down.body.error, /can’t be reached/);
  // a missing field comes back with the field named
  const miss = await A('POST', '/api/admin/registration/register', { entity: 'X', contact: 'Y' });
  assert.equal(miss.status, 400); assert.deepEqual(miss.body.fields, ['email']);
  // with no key, checking for an update sends nothing
  const n = seen.length; assert.equal((await A('POST', '/api/admin/registration/check')).body.status, 'no_key'); assert.equal(seen.length, n);
  // signing in and every page keep working throughout
  assert.equal((await B('GET', '/api/docs')).status, 200);
});
