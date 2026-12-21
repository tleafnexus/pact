'use strict';
// RM-30 in effect on a date: the version in effect that day and the memos in effect that day.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-ondate-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
let server, base, cookie = '';
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });
const A = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json() };
};
const content = text => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'Radio', subs: [{ id: 'u1', title: 'Channels', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text, items: [] }] }] }] });

test('the version and memos in effect on a date, and printing it is recorded', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const dept = (await A('GET', '/api/me')).body.depts[0].id;
  const id = (await A('POST', '/api/docs', { dept_id: dept, title: 'Radio', type: 'sop', content: content('Use channel 1.') })).body.id;
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { approve_rest: true })).status, 200);
  let d = (await A('GET', `/api/docs/${id}`)).body;
  assert.equal((await A('PUT', `/api/docs/${id}/draft`, { content: content('Use channel 2.'), rev: d.rev })).status, 200);
  assert.equal((await A('POST', `/api/docs/${id}/publish`, { approve_rest: true })).status, 200);
  // as if version 1 took effect in 2024 and version 2 in mid-2025
  await db('doc_versions').where({ doc_id: id, version: 1 }).update({ effective_on: '2024-01-01' });
  await db('doc_versions').where({ doc_id: id, version: 2 }).update({ effective_on: '2025-06-01' });
  assert.equal((await A('PUT', `/api/docs/${id}/memos/m1`, { data: { no: 'Memo 1', title: 'Use channel 3', targets: ['b1'], date: '2024-03-01', days: 31 } })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${id}/memos/m2`, { data: { no: 'Memo 2', title: 'Patch', targets: ['b1'], date: '2025-02-01' } })).status, 200);
  const m2 = await db('memos').where({ id: 'm2' }).first();
  await db('memos').where({ id: 'm2' }).update({ data: JSON.stringify({ ...JSON.parse(m2.data), state: 'rescinded', closed: '2025-03-01' }) });

  const before1 = await A('GET', `/api/docs/${id}?on=2023-12-31`);
  assert.equal(before1.status, 404); assert.match(before1.body.error, /January 1, 2024/);
  assert.equal((await A('GET', `/api/docs/${id}?on=yesterday`)).status, 400);
  let r = (await A('GET', `/api/docs/${id}?on=2024-03-15`)).body;
  assert.equal(r.version, 1); assert.equal(r.view, 'version'); assert.equal(r.content.secs[0].subs[0].blocks[0].text, 'Use channel 1.');
  assert.deepEqual(r.on, { date: '2024-03-15', memos: ['m1'] });
  assert.deepEqual((await A('GET', `/api/docs/${id}?on=2024-04-01`)).body.on.memos, ['m1'], 'the expiry day still counts');
  assert.deepEqual((await A('GET', `/api/docs/${id}?on=2024-05-01`)).body.on.memos, []);
  r = (await A('GET', `/api/docs/${id}?on=2025-02-15`)).body;
  assert.equal(r.version, 1); assert.deepEqual(r.on.memos, ['m2']);
  assert.deepEqual((await A('GET', `/api/docs/${id}?on=2025-03-01`)).body.on.memos, [], 'rescinded that day');
  r = (await A('GET', `/api/docs/${id}?on=2025-06-01`)).body;
  assert.equal(r.version, 2); assert.equal(r.content.secs[0].subs[0].blocks[0].text, 'Use channel 2.');

  assert.equal((await A('POST', `/api/docs/${id}/printed-on`, { on: '2024-03-15' })).body.version, 1);
  const log = await db('audit').where({ action: 'doc.print_on' }).first();
  assert.deepEqual(JSON.parse(log.detail), { title: 'Radio', on: '2024-03-15', version: 1 });
});

test('RM-41: memo cards link to the parts the memo overrides, in document order', async () => {
  const id = (await A('GET', '/api/docs')).body.find(d => d.title === 'Radio').id;
  assert.equal((await A('PUT', `/api/docs/${id}/memos/m3`, { data: { no: 'Memo 3', title: 'Both', targets: ['b1', 'u1'], date: '2025-01-01' } })).status, 200);
  assert.equal((await A('PUT', `/api/docs/${id}/memos/m4`, { data: { no: 'Memo 4', title: 'Nothing tagged', targets: [], date: '2025-01-01' } })).status, 200);
  const card = (await A('GET', '/api/dashboard')).body.cards.find(c => c.key === 'memos');
  const m3 = card.items.find(x => x.title.startsWith('Memo 3')), m4 = card.items.find(x => x.title.startsWith('Memo 4'));
  assert.equal(m3.link, `#doc-${id}-memo-m3`);
  assert.deepEqual(m3.parts, [{ label: '1.1', link: `#doc-${id}-at-u1?m=m3` }, { label: '1.1.1', link: `#doc-${id}-at-b1?m=m3` }]);
  assert.equal(m4.link, `#doc-${id}-memo-m4`); assert.deepEqual(m4.parts, []);
});
