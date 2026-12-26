'use strict';
// RM-39.9 to 39.11: new signed versions of an agreement: full agreement or reopener, differences
// decided one by one (or in bulk), an optional second check, and only changed articles reproofread.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-agrv-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const { parseReopened } = require('../server/agrversions.js');
let server, base;
before(async () => { await migrate(); await require('./fixtures').seed(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), Hk = client();
let hr, id;
const p = (id, num, text, items) => ({ id, type: 'p', num, text, items: items || [] });
const art = (id, num, title, blocks) => ({ id, num, kind: 'article', title, subs: [{ id: 's' + id, num: '', title: '', blocks }] });
const V1 = () => ({ secs: [
  art('a1', '1', 'Recognition', [p('n11', '1.1', 'The County recognizes the Union.'), p('n12', '1.2', 'This covers dispatchers.')]),
  art('a2', '2', 'Hours of Work', [p('n21', '2.1', 'The workweek is 40 hours.'), p('n22', '2.2', 'Overtime is paid at time and a half.', [{ id: 'i1', text: 'Callback is paid for two hours.', items: [] }])]),
  art('a3', '3', 'Bulletin Boards', [p('n31', '3.1', 'The County provides a bulletin board.')]) ] });
const text = (c, num) => { for (const s of c.secs) for (const u of s.subs) for (const b of u.blocks) if (b.num === num) return b; return null; };

test('reopened articles and parts are written like 19, 21.3 or Appendix B', () => {
  assert.deepEqual(parseReopened('19, 21.3; Appendix b').map(r => [r.art, r.part]), [['N:19', null], ['N:21', '21.3'], ['A:B', null]]);
  assert.throws(() => parseReopened('the overtime stuff'));
});

test('a full agreement: every article compared; decisions build the new version', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  hr = (await A('POST', '/api/admin/depts', { code: 'HR', name: 'Human Resources' })).body.id;
  const hid = (await A('POST', '/api/admin/users', { username: 'hank', first_name: 'Hank', last_name: 'Hale', password: 'password123' })).body.id;
  await A('PUT', `/api/admin/depts/${hr}/members/${hid}`, { role: 'admin' });
  await db('users').where({ id: hid }).update({ is_admin: true }); // a second corrector
  await Hk('POST', '/api/login', { username: 'hank', password: 'password123' });
  const mdc = (await A('GET', '/api/unions')).body[0].id;
  id = (await A('POST', '/api/agreements', { dept_id: hr, title: 'DOA CBA', union_id: mdc, term_start: '2025-07-01', term_end: '2028-06-30', content: V1() })).body.id;
  for (const s of ['a1', 'a2', 'a3']) await A('POST', `/api/agreements/${id}/articles/${s}/proofread`, { page: 1 });
  // the file: 2.2 changed and a new 2.3; Article 3 missing (an import gap?); a new Article 4; curly quotes in 1.1 don't count
  const file = { secs: [
    art('x1', '1', 'Recognition', [p('y11', '1.1', 'The County  recognizes the Union.'), p('y12', '1.2', 'This covers dispatchers.')]),
    art('x2', '2', 'Hours of Work', [p('y21', '2.1', 'The workweek is 40 hours.'), p('y22', '2.2', 'Overtime is paid at double time.', [{ id: 'j1', text: 'Callback is paid for two hours.', items: [] }]), p('y23', '2.3', 'Shift trades need approval.')]),
    art('x4', '4', 'Wellness', [p('y41', '4.1', 'Peer support is available.')]) ] };
  file.secs[1].subs[0].blocks[1].ocr_low = ['double', 'nowhere']; // OCR wasn't sure of a word in 2.2 (39.11)
  assert.equal((await A('POST', `/api/agreements/${id}/loads`, { kind: 'full', content: file })).status, 400, 'needs a name');
  const L = await A('POST', `/api/agreements/${id}/loads`, { kind: 'full', name: '2026 agreement', signed_on: '2026-06-01', term_start: '2026-07-01', term_end: '2029-06-30', content: file });
  assert.equal(L.status, 200);
  assert.equal((await A('POST', `/api/agreements/${id}/loads`, { kind: 'full', name: 'again', content: file })).status, 409, 'one at a time');
  const cur = (await A('GET', `/api/agreements/${id}/loads/current`)).body;
  assert.deepEqual(cur.articles.map(a => [a.name, a.status, a.diffs.map(d => d.op).join(',')]), [['Article 2', 'changed', 'changed,added'], ['Article 4', 'new', 'newart'], ['Article 3', 'removed', 'delart']]);
  assert.equal(cur.same, 1);
  assert.deepEqual(cur.articles[0].diffs[0].low, ['double'], 'unsure OCR words in the new text are flagged, first');
  assert.equal(cur.articles[0].low, true);
  const k = cur.articles.flatMap(a => a.diffs).map(d => d.key);
  assert.equal((await A('POST', `/api/agreements/${id}/loads/${L.body.id}/finish`, {})).status, 409, 'not until everything is decided');
  await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { key: k[0], d: 'accept' });
  assert.equal((await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { key: k[1], d: 'edit', text: 'Shift trades need a supervisor’s approval.' })).status, 200);
  await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { key: k[3], d: 'reject' }); // Article 3 was an import gap: keep it
  const r = await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { remaining: true, d: 'accept' });
  assert.equal(r.body.left, 0);
  const f = await A('POST', `/api/agreements/${id}/loads/${L.body.id}/finish`, {});
  assert.equal(f.status, 200); assert.equal(f.body.version, 2);
  assert.match(f.body.summary, /Articles 2 and 4 changed/);
  const d = (await A('GET', `/api/docs/${id}`)).body;
  assert.deepEqual(d.content.secs.map(s => s.num), ['1', '2', '3', '4'], 'Article 3 kept where it was');
  assert.equal(text(d.content, '2.2').text, 'Overtime is paid at double time.');
  assert.equal(text(d.content, '2.2').id, 'n22', 'the changed paragraph keeps its id, so links to it still work');
  assert.equal(text(d.content, '2.3').text, 'Shift trades need a supervisor’s approval.');
  assert.equal(text(d.content, '1.1').text, 'The County recognizes the Union.', 'spacing differences aren’t changes');
  assert.equal(d.content.secs[1].id, 'a2');
  const arts = d.agreement.articles;
  assert.ok(arts.a1.proofread_at && arts.a3.proofread_at, 'identical articles keep their proofreading');
  assert.equal(arts.a2.proofread_at, null, 'changed articles need proofreading again');
  assert.equal(d.agreement.term_start, '2026-07-01');
  const v1 = (await A('GET', `/api/docs/${id}?version=1`)).body.content;
  assert.equal(text(v1, '2.2').text, 'Overtime is paid at time and a half.', 'the earlier version is unchanged');
});

test('a reopener: only the reopened parts count; other differences are listed and ignored unless brought in; second check', async () => {
  const cur = (await A('GET', `/api/docs/${id}`)).body.content;
  const file = JSON.parse(JSON.stringify(cur));
  text(file, '2.1').text = 'The workweek is 37.5 hours.';           // reopened
  text(file, '2.2').text = 'Overtime is paid at dbl time.';          // outside the reopened part: an import error
  text(file, '1.2').text = 'This covers dispatchers and call takers.'; // outside: maybe a real change
  const L = await A('POST', `/api/agreements/${id}/loads`, { kind: 'reopener', name: '2029 reopener', reopened: '2.1', second_check: true, content: file });
  assert.equal(L.status, 200);
  let c = (await A('GET', `/api/agreements/${id}/loads/current`)).body;
  assert.deepEqual(c.articles.map(a => [a.name, a.diffs.length]), [['Article 2', 1]]);
  assert.deepEqual(c.outside.map(o => o.name).sort(), ['Article 1', 'Article 2']);
  assert.equal((await A('POST', `/api/agreements/${id}/loads/${L.body.id}/bring`, { key: 'N:1' })).status, 200);
  c = (await A('GET', `/api/agreements/${id}/loads/current`)).body;
  assert.deepEqual(c.articles.map(a => a.name), ['Article 1', 'Article 2']);
  await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { article: c.articles[1].key, d: 'accept' });
  await A('POST', `/api/agreements/${id}/loads/${L.body.id}/decide`, { remaining: true, d: 'accept' });
  const f = await A('POST', `/api/agreements/${id}/loads/${L.body.id}/finish`, {});
  assert.deepEqual(f.body, { ok: true, waiting: true });
  assert.ok((await db('notifications').where({ user_id: (await db('users').where({ username: 'hank' }).first()).id, kind: 'agreement.load' })).length, 'the other corrector is asked');
  assert.equal((await A('POST', `/api/agreements/${id}/loads/${L.body.id}/confirm`, {})).status, 403, 'not by the same person');
  assert.equal((await Hk('POST', `/api/agreements/${id}/loads/${L.body.id}/send-back`, {})).status, 400, 'needs a note');
  const ok = await Hk('POST', `/api/agreements/${id}/loads/${L.body.id}/confirm`, {});
  assert.equal(ok.status, 200); assert.equal(ok.body.version, 3);
  const d = (await A('GET', `/api/docs/${id}`)).body.content;
  assert.equal(text(d, '2.1').text, 'The workweek is 37.5 hours.');
  assert.equal(text(d, '2.2').text, 'Overtime is paid at double time.', 'the import error outside the reopened part is ignored');
  assert.equal(text(d, '1.2').text, 'This covers dispatchers and call takers.', 'brought in on purpose');
  const v = (await A('GET', `/api/docs/${id}/versions`)).body.find(x => x.version === 3);
  assert.match(v.note, /reopened 2\.1; Article 1 brought in on purpose/);
  const log = JSON.parse((await db('agr_loads').where({ id: L.body.id }).first()).log).map(x => x.what);
  assert.ok(log.some(w => w.startsWith('Accepted all in Article 2')) && log.includes('Confirmed the decisions'));
});

test('amendments: tagged to articles, permanent, corrected like articles; a new agreement replaces an old one', async () => {
  const d = (await A('GET', `/api/docs/${id}`)).body;
  const a2 = d.content.secs.find(s => s.num === '2').id;
  assert.equal((await A('POST', `/api/agreements/${id}/amendments`, { title: 'MOU 2026-01', text: 'x', articles: [] })).status, 400, 'needs articles');
  const m = await A('POST', `/api/agreements/${id}/amendments`, { title: 'MOU 2026-01', kind: 'MOU', signed_on: '2026-03-01', articles: [a2], text: 'Article 2.1 is amended to read: the workweek is 36 hours.\n\nThis MOU expires with the agreement.' });
  assert.equal(m.status, 200);
  let info = (await A('GET', `/api/docs/${id}`)).body.agreement;
  assert.equal(info.amendments.length, 1); assert.deepEqual(info.amendments[0].articles, [a2]); assert.equal(info.amendments[0].paras.length, 2);
  const P = info.amendments[0].paras;
  const c = await A('PUT', `/api/agreements/${id}/amendments/${m.body.id}`, { paras: [{ id: P[0].id, text: 'Article 2.1 is amended to read: the workweek is 36.5 hours.' }], page: 2 });
  assert.equal(c.body.corrected, 1);
  const cor = (await A('GET', `/api/agreements/${id}/corrections`)).body;
  assert.equal(cor[0].article, 'MOU 2026-01'); assert.equal(cor[0].page, 2);
  assert.equal((await A('DELETE', `/api/agreements/${id}/amendments/${m.body.id}`, {})).status, 400, 'a reason');
  // a successor agreement replaces this one: the old one is archived and each points to the other
  const mdc = (await A('GET', '/api/unions')).body[0].id;
  const nu = await A('POST', '/api/agreements', { dept_id: hr, title: 'DOA CBA 2029', union_id: mdc, replaces: id, content: V1() });
  assert.equal(nu.status, 200);
  const old = (await A('GET', `/api/docs/${id}`)).body;
  assert.ok(old.doc.archived_at || old.records && old.records.archived_at || (await db('docs').where({ id }).first()).archived_at, 'archived');
  assert.equal(old.agreement.replaced_by.id, nu.body.id);
  assert.equal((await A('GET', `/api/docs/${nu.body.id}`)).body.agreement.replaces.id, id);
  assert.ok(!(await A('GET', '/api/agreements')).body.agreements.some(a => a.id === id), 'off the Agreements page, still reachable');
});
