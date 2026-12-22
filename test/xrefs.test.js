'use strict';
// RM-33 links between documents (and RM-39.7 to agreement articles).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-xrefs-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const { agrLabels } = require('../server/xrefs.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), B = client();
const content = () => ({ meta: {}, refs: [], secs: [
  { id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text: 'Use channel 1.', items: [{ id: 'i1', text: 'Fire', items: [] }] }] }] },
  { id: 's2', title: 'Inside', restricted: true, subs: [{ id: 'u2', title: 'Codes', by: '', date: '', blocks: [{ id: 'b2', type: 'p', text: 'Secret', items: [] }] }] }] });

test('labels for links to another document follow its numbering; hidden parts and unreadable documents', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const ecc = (await A('GET', '/api/me')).body.depts[0].id;
  const hr = (await A('POST', '/api/admin/depts', { code: 'HR', name: 'Human Resources' })).body.id;
  const sop = (await A('POST', '/api/docs', { dept_id: ecc, title: 'Radio SOP', type: 'sop', content: content() })).body.id;
  await A('POST', `/api/docs/${sop}/publish`, { approve_rest: true });
  const draft = (await A('POST', '/api/docs', { dept_id: ecc, title: 'Unpublished', type: 'sop' })).body.id;
  const bid = (await A('POST', '/api/admin/users', { username: 'bo', first_name: 'Bo', last_name: 'Brown', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${hr}/members/${bid}`, { role: 'viewer' });
  await B('POST', '/api/login', { username: 'bo', password: 'password123' });
  const refs = [{ doc: sop, node: 'b1' }, { doc: sop, node: 'i1' }, { doc: sop, node: 'b2' }, { doc: sop, node: 'zz' }, { doc: draft, node: 'x' }];
  const r = (await B('POST', '/api/xrefs', { refs })).body;
  assert.deepEqual(r.map(x => [x.label, x.ok]), [['1.1.1', true], ['1.1.1 A', true], ['2.1.1', false], ['', false], ['', false]]);
  assert.equal(r[0].title, 'Radio SOP'); assert.equal(r[0].link, `#doc-${sop}-at-b1`); assert.ok(r[3].gone); assert.ok(r[4].none);
  assert.deepEqual((await A('POST', '/api/xrefs', { refs: [{ doc: sop, node: 'b2' }] })).body[0].ok, true, 'members see department-only parts');
  const parts = (await B('GET', `/api/docs/${sop}/parts`)).body.parts.map(p => p.label);
  assert.ok(parts.includes('1.1.1 A') && !parts.includes('2.1.1'), 'only the parts they can see');
  assert.equal((await B('GET', `/api/docs/${draft}/parts`)).status, 404);
  // a part moves: the link keeps pointing at it, with its new number
  const d = (await A('GET', `/api/docs/${sop}`)).body;
  const c = content(); c.secs[0].subs.unshift({ id: 'u0', title: 'New first', by: '', date: '', blocks: [] });
  await A('PUT', `/api/docs/${sop}/draft`, { content: c, rev: d.rev });
  await A('POST', `/api/docs/${sop}/publish`, { approve_rest: true });
  assert.equal((await B('POST', '/api/xrefs', { refs: [{ doc: sop, node: 'b1' }] })).body[0].label, '1.2.1');
});

test('agreements keep their own numbers', () => {
  const L = agrLabels({ secs: [{ id: 'a12', num: '12', kind: 'article', title: 'OVERTIME', subs: [{ id: 's', title: '', blocks: [{ id: 'p', num: '12.3', text: 'x', items: [{ id: 'q', num: '12.3.1', text: 'y', items: [] }] }] }] }, { id: 'ab', num: 'B', kind: 'appendix', title: 'RATES', subs: [] }] });
  assert.equal(L.get('a12').label, 'Article 12'); assert.equal(L.get('p').label, '12.3'); assert.equal(L.get('q').label, '12.3.1'); assert.equal(L.get('ab').label, 'Appendix B');
});
