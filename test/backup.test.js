'use strict';
// Backups and restore (RM-13): make one, download it, restore it into a fresh PACT and check it.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-backup-test-'));
process.env.BACKUP_DIR = path.join(process.env.DATA_DIR, 'bk');
process.env.BACKUP_COPY_DIR = path.join(process.env.DATA_DIR, 'bk2');
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const N = require('../server/notify.js');
const B = require('../server/backup.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; N.setTestTransport({ sendMail: async () => ({}) }); });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
function client() {
  let cookie = '';
  return async (method, url, body, raw) => {
    const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) }, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), headers: r.headers };
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
const A = client(), V = client();
let docId, fileId, name;

test('make a backup by hand; only site admins', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'HR', deptName: 'Human Resources',
    sample: { title: 'Leave Policy', content: { meta: {}, refs: [], secs: [{ id: 's1', title: 'One', subs: [{ id: 'u1', title: 'Leave', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text: 'Ask first.', items: [] }] }] }] } } });
  docId = (await A('GET', '/api/docs')).body[0].id;
  await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true });
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('%PDF-1.4 memo')], { type: 'application/pdf' }), 'memo.pdf');
  fileId = (await A('POST', `/api/docs/${docId}/files`, fd)).body.id;
  const vid = (await A('POST', '/api/admin/users', { username: 'vi', name: 'Vi Viewer', password: 'password123' })).body.id;
  await V('POST', '/api/login', { username: 'vi', password: 'password123' });
  assert.equal((await V('GET', '/api/admin/backups')).status, 403);
  assert.equal((await V('POST', '/api/admin/backups')).status, 403);
  const r = await A('POST', '/api/admin/backups');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  name = r.body.name;
  assert.match(name, /^pact-backup-\d{4}-\d{2}-\d{2}_\d{4}\.tar\.gz$/);
  assert.equal(r.body.docs, 1); assert.equal(r.body.files, 1);
  const g = (await A('GET', '/api/admin/backups')).body;
  assert.equal(g.state.last_ok, true); assert.equal(g.backups[0].name, name); assert.ok(g.backups[0].size > 0);
  assert.ok(fs.existsSync(path.join(process.env.BACKUP_COPY_DIR, name)), 'second copy made');
  assert.equal((await V('GET', `/api/admin/backups/${name}`, null, true)).status, 403);
  assert.equal((await A('GET', '/api/admin/backups/..%2Fpact.sqlite', null, true)).status, 404);
  const dl = await A('GET', `/api/admin/backups/${name}`, null, true);
  assert.equal(dl.status, 200); assert.ok(dl.buf.length > 100);
  assert.ok(await db('audit').where({ action: 'backup.download' }).first());
});

test('restore into a fresh data folder brings everything back', async () => {
  // changes made after the backup are not in it
  await A('POST', '/api/docs', { dept_id: (await A('GET', '/api/me')).body.depts[0].id, title: 'After the backup', type: 'other' });
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-restored-'));
  fs.writeFileSync(path.join(fresh, 'pact.sqlite'), 'old junk');
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'restore.js'), path.join(process.env.BACKUP_DIR, name), '--data', fresh, '--yes']).toString();
  assert.match(out, /1 documents, 1 versions, 2 people, 1 uploaded files/);
  assert.ok(fs.readdirSync(fresh).some(n => n.startsWith('before-restore-')), 'old data moved aside');
  const check = execFileSync(process.execPath, ['-e', `
    const { db, migrate } = require('./server/db.js');
    migrate().then(async () => {
      const docs = (await db('docs').select('title')).map(d => d.title);
      const v = (await db('doc_versions').count({ n: '*' }))[0].n;
      const f = await db('files').first();
      console.log(JSON.stringify({ docs, v, stored: require('fs').existsSync(require('path').join(process.env.DATA_DIR, 'uploads', f.stored)) }));
      await db.destroy();
    });`], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: fresh, BACKUP_DIR: '', BACKUP_COPY_DIR: '' } }).toString();
  const c = JSON.parse(check.trim().split('\n').pop());
  assert.deepEqual(c.docs, ['Leave Policy']); assert.equal(Number(c.v), 1); assert.equal(c.stored, true);
  // a file that isn't a backup is refused
  const bad = path.join(fresh, 'x.tar.gz'); fs.writeFileSync(bad, 'nope');
  assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'restore.js'), bad, '--data', fresh, '--yes'], { stdio: 'pipe' }));
});

test('nightly: runs once a day from the backup hour; tells site admins when backups stop working', async () => {
  const st = await B.getState();
  await db('settings').where({ key: 'backup' }).update({ value: JSON.stringify({ ...st, last_at: '2020-01-01T10:00:00Z' }) });
  const early = new Date(); early.setHours(Math.max(0, B.HOUR - 1));
  if (B.HOUR > 0) { await B.tick(N, early); assert.equal((await B.getState()).last_at, '2020-01-01T10:00:00Z', 'not before the backup hour'); }
  const late = new Date(); late.setHours(B.HOUR + 1 > 23 ? 23 : B.HOUR + 1);
  await B.tick(N, late);
  const s2 = await B.getState();
  assert.notEqual(s2.last_at, '2020-01-01T10:00:00Z');
  await B.tick(N, late);
  assert.equal((await B.getState()).last_at, s2.last_at, 'once a day');
  await db('settings').where({ key: 'backup' }).update({ value: JSON.stringify({ ...s2, last_ok_at: new Date(Date.now() - 3 * 864e5).toISOString() }) });
  await B.tick(N, late); await B.tick(N, late);
  const bell = (await A('GET', '/api/notifications')).body.items.filter(n => n.kind === 'backup.problem');
  assert.equal(bell.length, 1); assert.match(bell[0].title, /hasn’t made a backup that worked for more than two days/); assert.equal(bell[0].link, '#admin/site/backups');
  assert.equal((await V('GET', '/api/notifications')).body.items.filter(n => n.kind === 'backup.problem').length, 0, 'site admins only');
});
