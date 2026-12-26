'use strict';
// RM-31 release copies and RM-32.5/32.6 transfers to Records, County Legal's approval and disposal.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const cp = require('child_process');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-rel-'));
const { app, migrate, H } = require('../server/index.js');
const { db } = require('../server/db.js');
const { redact, outline, tidy } = require('../server/releases.js');
const X = require('../server/export.js');
let server, base;
before(async () => { await migrate(); await require('./fixtures').seed(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const client = () => { let cookie = ''; return async (method, url, body, raw) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: raw && r.ok ? Buffer.from(await r.arrayBuffer()) : await r.json() };
}; };
const A = client(), R = client(), L = client();
const engine = X.engine().ok && fs.existsSync('/usr/bin/pdftotext');
const sub = (id, title, blocks, x) => ({ id, title, by: '', date: '', blocks, ...(x || {}) });
const p = (id, text, items) => ({ id, type: 'p', text, items: items || [] });
const CONTENT = () => ({ meta: {}, refs: [], secs: [
  { id: 's1', title: 'Radio', subs: [sub('u1', 'Talkgroups', [p('b1', 'Use the main talkgroup.', [{ id: 'i1', text: 'Fire on TAC 2.', items: [] }, { id: 'i2', text: 'Secret console code 4471.', items: [] }]), p('b2', 'Log every call.')]),
    sub('u2', 'Staff phones', [p('b3', 'Call 555-0100.')], { restricted: true })] },
  { id: 's2', title: 'Security', subs: [sub('u3', 'Door codes', [p('b4', 'The back door code is 9911.')])] }] });
let dept, doc;

test('redaction removes the text of withheld parts and keeps the numbering', () => {
  const c = CONTENT(), O = outline(c);
  assert.deepEqual(O.filter(n => n.kind !== 'item').map(n => n.label), ['Section I', '1.1', '1.1.1', '1.1.2', '1.2', '1.2.1', 'Section II', '2.1', '2.1.1']);
  assert.equal(O.find(n => n.id === 'i2').label, '1.1.1 B');
  assert.deepEqual(tidy(O, ['s2', 'u3', 'b4', 'i2', 'nope']), ['s2', 'i2'], 'parts inside a withheld part go with it');
  const r = JSON.stringify(redact(c, ['s2', 'i2'], { i2: 'Security of public safety systems' }));
  assert.ok(!r.includes('4471') && !r.includes('9911') && !r.includes('Door codes'));
  assert.match(r, /\*Withheld \(Security of public safety systems\)\*/);
  const c2 = redact(c, ['s2', 'i2'], {});
  assert.equal(c2.secs[0].subs[0].blocks[0].items.length, 2, 'the list keeps its places');
  assert.equal(c2.secs[1].subs.length, 1, 'a withheld section keeps its subsections’ numbers');
});

test('profiles, setup and a release; liaison sees the transfer steps; Legal approves; disposal leaves a record', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  dept = (await A('GET', '/api/me')).body.depts[0].id;
  doc = (await A('POST', '/api/docs', { dept_id: dept, title: 'Radio SOP', type: 'sop', content: CONTENT() })).body.id;
  assert.equal((await A('POST', `/api/docs/${doc}/publish`, { approve_rest: true })).status, 200);
  await A('POST', '/api/admin/users', { username: 'rita', first_name: 'Rita', last_name: 'Reader', password: 'password123' });
  await R('POST', '/api/login', { username: 'rita', password: 'password123' });
  await db('docs').where({ id: doc }).update({ visibility: 'all' });
  assert.equal((await R('GET', `/api/docs/${doc}/release-setup`)).status, 403, 'readers don’t make release copies');
  const st = (await A('GET', `/api/docs/${doc}/release-setup`)).body;
  assert.deepEqual(st.restricted, ['u2'], 'department-only parts start withheld');
  assert.equal(st.version, 1);
  // a profile
  const pr = await A('POST', `/api/docs/${doc}/release-profiles`, { name: 'Public', parts: ['u2', 'i2'], reasons: { i2: 'Security' } });
  assert.equal(pr.status, 200);
  assert.equal((await A('POST', `/api/docs/${doc}/release-profiles`, { name: 'Public', parts: [] })).status, 409);
  const prof = (await A('GET', `/api/docs/${doc}/release-setup`)).body.profiles[0];
  assert.deepEqual(prof.parts, ['u2', 'i2']); assert.ok(prof.known.includes('b4'));
  // the preview text
  const pv = (await A('POST', `/api/docs/${doc}/release-preview`, { version: 1, withheld: ['u2', 'i2'], reasons: { i2: 'Security' } })).body.content;
  assert.ok(!JSON.stringify(pv).includes('4471') && !JSON.stringify(pv).includes('555-0100'));
  // the reasons list lives in records settings
  assert.equal((await A('PUT', '/api/records/settings', { release_reasons: ['Security', 'Personal information', 'Security'] })).status, 200);
  assert.deepEqual((await A('GET', `/api/docs/${doc}/release-setup`)).body.reasons, ['Security', 'Personal information']);
  if (engine) {
    const r = await A('POST', `/api/docs/${doc}/releases`, { version: 1, profile_id: prof.id, withheld: ['u2', 'i2', 's2'], reasons: { i2: 'Security' }, request_no: 'IPRA 2027-01', recipient: 'A. Requester', save_profile: true });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.withheld, 3);
    const pdf = await A('GET', `/api/releases/${r.body.id}/pdf`, null, true);
    assert.equal(pdf.status, 200); assert.match(pdf.body.toString('latin1'), /pdfaid:part='2'/);
    const tf = path.join(os.tmpdir(), `pact-rel-${process.pid}.pdf`); fs.writeFileSync(tf, pdf.body);
    const txt = cp.execFileSync('/usr/bin/pdftotext', [tf, '-']).toString(); fs.rmSync(tf);
    assert.match(txt, /Use the main talkgroup/); assert.match(txt, /Withheld \(Security\)/);
    for (const secret of ['4471', '9911', '555-0100', 'Door codes', 'Staff phones']) assert.ok(!txt.includes(secret), 'not in the PDF: ' + secret);
    const list = (await A('GET', `/api/docs/${doc}/releases`)).body;
    assert.equal(list[0].request_no, 'IPRA 2027-01'); assert.deepEqual(list[0].withheld.map(w => w.label), ['1.2', '1.1.1 B', 'Section II']);
    assert.deepEqual((await A('GET', `/api/docs/${doc}/release-setup`)).body.profiles[0].parts.sort(), ['i2', 's2', 'u2'], 'saved back to the profile');
    assert.equal((await R('GET', `/api/releases/${r.body.id}/pdf`)).status, 403);
  }

  // RM-32.5: archived two years ago under the default rule (transfer one year after obsolete): due now
  await A('POST', '/api/admin/users', { username: 'lia', first_name: 'Lia', last_name: 'Liaison', password: 'password123' });
  const lia = (await db('users').where({ username: 'lia' }).first()).id;
  await A('PUT', `/api/records/depts/${dept}`, { liaison_id: lia });
  await L('POST', '/api/login', { username: 'lia', password: 'password123' });
  const two = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10);
  assert.equal((await A('POST', `/api/docs/${doc}/archive`, { on: two, reason: 'Replaced by the new radio SOP' })).status, 200);
  let T = (await A('GET', `/api/docs/${doc}`)).body.records.transfer_state;
  assert.equal(T.action, 'transfer'); assert.ok(T.due <= new Date().toISOString().slice(0, 10)); assert.equal(T.can.confirm, true); assert.equal(T.can.dispose, false);
  assert.ok((await A('GET', '/api/admin/attention')).body.items.some(i => i.kind === 'xfer-due'));
  assert.ok((await L('GET', '/api/records/transfers')).body.due.some(x => x.id === doc), 'the liaison sees it');
  assert.equal((await R('POST', `/api/docs/${doc}/transfer/confirm`, { name: 'x', on: two, ref: 'r' })).status, 403);
  // reminders: the liaison is told it's due (once)
  await H.transferTick(); await H.transferTick();
  assert.equal((await db('notifications').where({ user_id: lia, kind: 'records.due' })).length, 1);
  // a legal hold stops everything
  const hold = await A('POST', `/api/docs/${doc}/holds`, { ref: 'L-1' });
  assert.equal((await L('POST', `/api/docs/${doc}/transfer/confirm`, { name: 'Rhonda Records', on: '2026-12-01', ref: '2026-114' })).status, 409);
  await A('POST', `/api/holds/${hold.body.id || (await db('legal_holds').first()).id}/lift`, { note: 'Case closed' });
  assert.equal((await L('POST', `/api/docs/${doc}/transfer/confirm`, { name: 'Rhonda Records', on: '2099-01-01', ref: '2026-114' })).status, 400, 'no future dates');
  assert.equal((await L('POST', `/api/docs/${doc}/transfer/confirm`, { name: 'Rhonda Records', on: '2026-12-01', ref: '2026-114' })).status, 200);
  T = (await A('GET', `/api/docs/${doc}`)).body.records.transfer_state;
  assert.equal(T.can.legal, true, 'the admin can record Legal’s approval'); assert.equal(T.can.dispose, false, 'not before Legal');
  assert.equal((await A('POST', `/api/docs/${doc}/transfer/dispose`, { confirm: 'Radio SOP' })).status, 403);
  assert.equal((await A('POST', `/api/docs/${doc}/transfer/legal`, { name: 'Lee Legal', on: '2026-12-02', ref: 'L-2026-07' })).status, 200);
  assert.equal((await A('POST', `/api/docs/${doc}/transfer/dispose`, { confirm: 'wrong' })).status, 400);
  assert.equal((await A('POST', `/api/docs/${doc}/transfer/dispose`, { confirm: 'Radio SOP' })).status, 200);
  assert.equal(await db('docs').where({ id: doc }).first(), undefined, 'gone');
  assert.equal((await db('doc_versions').where({ doc_id: doc })).length, 0);
  assert.equal((await db('releases').where({ doc_id: doc })).length, 0);
  const left = await db('disposed_docs').where({ id: doc }).first();
  assert.equal(left.title, 'Radio SOP'); assert.equal(JSON.parse(left.transfer).records.ref, '2026-114');
  const hit = (await A('GET', '/api/search?q=radio%20sop')).body.hits.find(h => h.where === 'Disposed of');
  assert.match(hit.text, /Transferred to Records on 2026-12-01, ref\. 2026-114/);
  assert.equal((await R('GET', '/api/search?q=radio%20sop')).body.hits.length, 0, 'not for people outside the department');
  assert.equal((await A('GET', '/api/records/transfers')).body.disposed[0].id, doc);
});
