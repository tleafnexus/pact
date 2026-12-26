'use strict';
// RM-32 (first round): records settings, non-records, archive and legal holds.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-records-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base;
before(async () => { await migrate(); await require('./fixtures').seed(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
}; };
const A = client(), B = client();
const content = text => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text, items: [] }] }] }] });
let dept, bid, id;

test('records settings: starting rule, who may change them, rules and what they affect', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  dept = (await A('GET', '/api/me')).body.depts[0].id;
  bid = (await A('POST', '/api/admin/users', { username: 'rita', name: 'Rita Records', password: 'password123' })).body.id;
  await B('POST', '/api/login', { username: 'rita', password: 'password123' });
  assert.equal((await B('GET', '/api/records/settings')).status, 403);
  let s = (await A('GET', '/api/records/settings')).body;
  assert.equal(s.rules.length, 1); assert.equal(s.rules[0].ref, 'Example state schedule 4.2.1');
  assert.match(s.rules[0].text, /Permanent; transfer to Records 1 year after superseded or obsolete/);
  assert.ok(s.types.every(t => t.rule_id === s.rules[0].id), 'every type starts on it'); assert.equal(s.settings.memo_rule_id, s.rules[0].id);
  assert.deepEqual(s.settings.leads, [90, 30]); assert.equal(s.settings.legal_required, true);
  assert.equal((await A('PUT', '/api/records/settings', { manager_id: bid })).status, 200);
  assert.equal((await B('GET', '/api/records/settings')).status, 200, 'the Records Manager has records settings');
  assert.equal((await B('PUT', '/api/records/settings', { legal: [bid] })).status, 403, 'only site admins name people');
  assert.equal((await B('PUT', '/api/records/settings', { leads: '30, 120, x' })).body.settings.leads.join(), '120,30');
  assert.equal((await B('POST', '/api/records/rules', { name: 'Bad', permanent: true, trigger: 'archived', action: 'destroy' })).status, 400);
  const r2 = (await B('POST', '/api/records/rules', { name: 'Training material', ref: 'GRRS', permanent: false, years: 3, trigger: 'archived', action: 'destroy' })).body.id;
  assert.ok(r2);
  assert.equal((await B('PUT', '/api/records/types/training', { rule_id: r2 })).status, 200);
  assert.deepEqual((await B('GET', `/api/records/rules/${r2}/affected`)).body.types, ['training']);
  assert.equal((await B('PUT', `/api/records/rules/${r2}`, { retired: true })).status, 409, 'in use');
  assert.equal((await B('PUT', `/api/records/depts/${dept}`, { liaison_id: bid })).status, 200);
  assert.equal((await A('GET', '/api/records/settings')).body.depts[0].liaison_id, bid);
});

test('archive: read-only, off the lists and search, brought back; a per-document rule needs a reason', async () => {
  id = (await A('POST', '/api/docs', { dept_id: dept, title: 'Radio', type: 'sop', content: content('Use channel 1.') })).body.id;
  assert.equal((await A('POST', `/api/docs/${id}/archive`, { reason: 'x' })).status, 409, 'never published');
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { approve_rest: true })).status, 200);
  let d = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal(d.records.record, true); assert.equal(d.records.rule.from, 'type'); assert.equal(d.records.can.archive, true);
  assert.equal((await A('POST', `/api/docs/${id}/archive`, {})).status, 400, 'reason needed');
  assert.equal((await A('POST', `/api/docs/${id}/archive`, { on: '2999-01-01', reason: 'x' })).status, 400, 'not in the future');
  assert.equal((await A('POST', `/api/docs/${id}/archive`, { on: '2026-01-15', reason: 'Replaced by SOP 5.3' })).status, 200);
  d = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal(d.records.archived.on, '2026-01-15'); assert.equal(d.records.archived.reason, 'Replaced by SOP 5.3');
  assert.equal(d.can.approve, false); assert.equal(d.can.memos, false);
  assert.ok(!(await A('GET', '/api/docs')).body.some(x => x.id === id));
  assert.ok((await A('GET', '/api/docs?archived=1')).body.some(x => x.id === id && x.archived_on === '2026-01-15'));
  assert.equal((await A('GET', '/api/search?q=channel')).body.hits.length, 0);
  assert.ok((await A('GET', '/api/search?q=channel&archived=1')).body.hits.every(h => h.archived === '2026-01-15'));
  assert.equal((await A('POST', `/api/docs/${id}/unarchive`, {})).status, 400);
  assert.equal((await A('POST', `/api/docs/${id}/unarchive`, { reason: 'Archived by mistake' })).status, 200);
  assert.ok((await A('GET', '/api/docs')).body.some(x => x.id === id));
  const r2 = (await A('GET', '/api/records/settings')).body.rules[1].id;
  assert.equal((await B('PUT', `/api/docs/${id}/retention`, { rule_id: r2 })).status, 400, 'reason needed');
  assert.equal((await B('PUT', `/api/docs/${id}/retention`, { rule_id: r2, reason: 'Training-only SOP' })).body.rule.from, 'document');
  assert.ok((await A('GET', `/api/records/rules/${r2}/affected`)).body.docs.some(x => x.id === id));
});

test('non-records and legal holds: a published document is deleted only as a non-record, never while held', async () => {
  assert.equal((await A('DELETE', `/api/docs/${id}`, { confirm: 'Radio' })).status, 409);
  assert.equal((await B('POST', `/api/docs/${id}/holds`, { ref: 'L-1' })).status, 403, 'not named for legal holds');
  await A('PUT', '/api/records/settings', { legal: [bid] });
  assert.equal((await B('POST', `/api/docs/${id}/holds`, {})).status, 400, 'reference needed');
  const h = (await B('POST', `/api/docs/${id}/holds`, { ref: 'L-2026-14', reason: 'Grievance 26-3' })).body.id;
  assert.equal((await A('GET', `/api/docs/${id}`)).body.records.holds[0].ref, 'L-2026-14');
  assert.equal((await A('PUT', `/api/docs/${id}/non-record`, { on: true, reason: 'Test' })).status, 409);
  assert.equal((await B('POST', `/api/holds/${h}/lift`, {})).status, 400);
  assert.equal((await B('POST', `/api/holds/${h}/lift`, { note: 'Grievance settled' })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${id}/non-record`, { on: true })).status, 400, 'reason needed');
  assert.equal((await A('PUT', `/api/docs/${id}/non-record`, { on: true, reason: 'Practice copy' })).status, 200);
  assert.equal((await A('DELETE', `/api/docs/${id}`, { confirm: 'Radio' })).status, 200);
  const acts = (await db('audit').select('action')).map(a => a.action);
  for (const a of ['records.settings', 'records.rule_add', 'doc.archive', 'doc.unarchive', 'doc.retention', 'doc.hold', 'doc.hold_lift', 'doc.non_record', 'doc.delete']) assert.ok(acts.includes(a), a);
});
