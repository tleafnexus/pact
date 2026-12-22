'use strict';
// RM-35 definitions and acronyms: shared lists, who keeps them, and published versions keeping
// the meanings they were published with.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-glossary-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const { termRe, textOf } = require('../server/glossary.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), V = client(), P = client();
const content = (text, defs) => ({ meta: {}, refs: [], defs: defs || [], defsSuggest: [{ term: 'X', meaning: 'waiting' }], secs: [
  { id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text, items: [] }] }] }] });

test('terms match whole words; acronyms match their capitals exactly', () => {
  assert.ok(termRe('CAD').test('Use CAD now')); assert.ok(!termRe('CAD').test('a cad of a man')); assert.ok(!termRe('CAD').test('CADS'));
  assert.ok(termRe('mutual aid').test('Request Mutual  Aid'));
  assert.equal(textOf(content('See [#=b1] and **NCIC**')).includes('NCIC'), true);
});

test('department and county lists: who keeps them, overrides, and what a published version keeps', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const ecc = (await A('GET', '/api/me')).body.depts[0].id;
  const vid = (await A('POST', '/api/admin/users', { username: 'vi', first_name: 'Vi', last_name: 'Viewer', password: 'password123' })).body.id;
  const pid = (await A('POST', '/api/admin/users', { username: 'pat', first_name: 'Pat', last_name: 'Approver', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${ecc}/members/${vid}`, { role: 'viewer' });
  await A('PUT', `/api/admin/depts/${ecc}/members/${pid}`, { role: 'approver' });
  await V('POST', '/api/login', { username: 'vi', password: 'password123' });
  await P('POST', '/api/login', { username: 'pat', password: 'password123' });

  // the county list is the site admins'; a department's list is for people with Document settings there
  assert.equal((await P('POST', '/api/glossary', { term: 'CAD', meaning: 'Computer Aided Dispatch' })).status, 403);
  assert.equal((await A('POST', '/api/glossary', { term: 'CAD', meaning: 'Computer Aided Dispatch' })).status, 200);
  assert.equal((await V('POST', '/api/glossary', { dept_id: ecc, term: 'NCIC', meaning: 'x' })).status, 403);
  const ncic = (await P('POST', '/api/glossary', { dept_id: ecc, term: 'NCIC', meaning: 'National Crime Information Center' })).body.id;
  assert.equal((await P('POST', '/api/glossary', { dept_id: ecc, term: 'ncic', meaning: 'national crime information center' })).status, 409, 'the same meaning twice');
  // a term can have more than one meaning
  await A('POST', '/api/glossary', { term: 'TAC', meaning: 'Terminal Agency Coordinator', note: 'NCIC' });
  await A('POST', '/api/glossary', { term: 'TAC', meaning: 'Tactical channel', note: 'Radio' });
  await P('POST', '/api/glossary', { dept_id: ecc, term: 'CAD', meaning: 'Computer-Aided Dispatch (department)' });
  const g = (await V('GET', `/api/glossary?dept=${ecc}`)).body;
  assert.deepEqual(g.can, { county: false, dept: false });
  assert.deepEqual(g.shared.map(s => [s.term, s.from, !!s.overrides_county]), [['CAD', 'dept', true], ['NCIC', 'dept', false], ['TAC', 'county', false], ['TAC', 'county', false]]);
  assert.equal((await P('GET', `/api/glossary?dept=${ecc}`)).body.can.dept, true);

  // the document defines PSAP itself; CAD and NCIC come from the department list
  const doc = (await A('POST', '/api/docs', { dept_id: ecc, title: 'Radio SOP', type: 'sop',
    content: content('Use CAD, then NCIC, then call the PSAP on TAC 2.', [{ id: 'd1', term: 'PSAP', meaning: 'Public Safety Answering Point', note: '', replace: true },
      { id: 'd2', term: 'TAC', meaning: 'Training and Compliance', note: '' }]) })).body.id;
  assert.deepEqual((await A('GET', '/api/glossary/uses?term=NCIC')).body.map(d => d.id), [doc]);
  assert.deepEqual((await A('GET', '/api/glossary/uses?term=PSAP')).body, [], 'a document with its own meaning isn’t affected by the list');
  await A('POST', `/api/docs/${doc}/publish`, { approve_rest: true });
  const pub = async () => (await V('GET', `/api/docs/${doc}?view=published`)).body.content;
  let c = await pub();
  assert.deepEqual(c.defsShared.map(s => [s.term, s.meaning]), [['CAD', 'Computer-Aided Dispatch (department)'], ['NCIC', 'National Crime Information Center'], ['TAC', 'Tactical channel'], ['TAC', 'Terminal Agency Coordinator']],
    'a document’s own meaning for TAC adds to the shared ones');
  assert.equal(c.defsSuggest, undefined, 'suggestions waiting from an import stay out of versions');

  // changing a shared meaning doesn't change what was published; the next version picks it up
  assert.equal((await V('PUT', `/api/glossary/${ncic}`, { term: 'NCIC', meaning: 'changed' })).status, 403);
  assert.equal((await P('PUT', `/api/glossary/${ncic}`, { term: 'NCIC', meaning: 'National Crime Information Center (FBI)' })).status, 200);
  c = await pub();
  assert.equal(c.defsShared.find(s => s.term === 'NCIC').meaning, 'National Crime Information Center');
  const d = (await A('GET', `/api/docs/${doc}`)).body;
  // replacing the shared meanings of TAC in this document
  const defs = d.content.defs.map(x => x.term === 'TAC' ? { ...x, replace: true } : x);
  await A('PUT', `/api/docs/${doc}/draft`, { content: content('Use CAD, then NCIC, then call the PSAP on TAC 2. Updated.', defs), rev: d.rev });
  await A('POST', `/api/docs/${doc}/publish`, { approve_rest: true });
  c = await pub();
  assert.equal(c.defsShared.find(s => s.term === 'NCIC').meaning, 'National Crime Information Center (FBI)');
  assert.ok(!c.defsShared.some(s => s.term === 'TAC'), 'replaced, not added to');
  const old = (await V('GET', `/api/docs/${doc}?version=1`)).body.content;
  assert.equal(old.defsShared.find(s => s.term === 'NCIC').meaning, 'National Crime Information Center', 'version 1 never changes');

  // removing is recorded
  assert.equal((await P('DELETE', `/api/glossary/${ncic}`)).status, 200);
  const acts = (await db('audit').where('action', 'like', 'glossary.%').select('action')).map(r => r.action);
  assert.deepEqual(acts, ['glossary.add', 'glossary.add', 'glossary.add', 'glossary.add', 'glossary.add', 'glossary.change', 'glossary.remove']);
});
