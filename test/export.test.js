'use strict';
// Phase 4: the PDF engine (PDF/A), the records package (zip with manifest and checksums), the
// drop folder, the data file and the "kept in PACT" setting.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto'); const zlib = require('zlib');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-export-'));
const drop = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-drop-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const X = require('../server/export.js');
let server, base;
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); delete process.env.RECORDS_DROP_DIR; });
const client = () => { let cookie = ''; return async (method, url, body, raw) => {
  const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, headers: r.headers, body: raw && r.ok ? Buffer.from(await r.arrayBuffer()) : await r.json() };
}; };
const A = client(), R = client();
const engine = X.engine().ok;
// reads a stored zip back: name → data
function unzip(buf) {
  const out = {}; let i = buf.readUInt32LE(buf.length - 6), n = buf.readUInt16LE(buf.length - 12);
  for (let k = 0; k < n; k++) {
    assert.equal(buf.readUInt32LE(i), 0x02014b50);
    const crc = buf.readUInt32LE(i + 16), size = buf.readUInt32LE(i + 20), nl = buf.readUInt16LE(i + 28), off = buf.readUInt32LE(i + 42);
    const name = buf.slice(i + 46, i + 46 + nl).toString('utf8'), ln = buf.readUInt16LE(off + 26), data = buf.slice(off + 30 + ln, off + 30 + ln + size);
    assert.equal(zlib.crc32(data) >>> 0, crc, 'crc of ' + name); out[name] = data; i += 46 + nl;
  }
  return out;
}

test('the zip writer makes a valid archive with UTF-8 names', () => {
  const z = X.zip([{ name: 'a/one.txt', data: Buffer.from('hello') }, { name: 'a/b/ñame.json', data: Buffer.from('{}') }]);
  const f = unzip(z);
  assert.equal(f['a/one.txt'].toString(), 'hello'); assert.equal(f['a/b/ñame.json'].toString(), '{}');
  assert.equal(X.safe('SOP: 5.3 / Radio "ops"?'), 'SOP 5.3 Radio ops');
});

test('records settings: drop folder needs IT’s folder, kept in PACT needs who approved it; packages need the right people', async () => {
  await A('POST', '/api/setup', { username: 'admin', first_name: 'Ada', last_name: 'Admin', password: 'longenough1', deptCode: 'ECC', deptName: 'Emergency Communications' });
  const dept = (await A('GET', '/api/me')).body.depts[0].id;
  assert.equal((await A('PUT', '/api/records/settings', { drop_folder: true })).status, 400, 'no folder set up');
  assert.equal((await A('PUT', '/api/records/settings', { keep_in_pact: true })).status, 400, 'who approved it');
  assert.equal((await A('PUT', '/api/records/settings', { keep_in_pact: true, keep_note: 'Records Manager, memo 2027-04' })).status, 200);
  process.env.RECORDS_DROP_DIR = drop;
  assert.equal((await A('PUT', '/api/records/settings', { drop_folder: true, include_data: true })).status, 200);
  const S = (await A('GET', '/api/records/settings')).body;
  assert.equal(S.settings.keep_note, 'Records Manager, memo 2027-04'); assert.equal(S.drop_dir, true); assert.ok('ok' in S.pdf_engine);
  // a document, published
  const sub = (id, title, text, x) => ({ id, title, by: '', date: '', blocks: [{ id: 'b' + id, type: 'p', text, items: [] }], ...(x || {}) });
  const d = { id: (await A('POST', '/api/docs', { dept_id: dept, title: 'Radio Procedures', type: 'sop', content: { meta: {}, refs: [], secs: [
    { id: 's1', title: 'Radio', subs: [sub('u1', 'Talkgroups', 'Use the main talkgroup.'), sub('u2', 'Staff phones', 'Call 555-0100.', { restricted: true })] }] } })).body.id };
  const pub = await A('POST', `/api/docs/${d.id}/publish`, { approve_rest: true });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  await db('docs').where({ id: d.id }).update({ visibility: 'all' });
  // a reader can't make a records package
  await A('POST', '/api/admin/users', { username: 'rita', first_name: 'Rita', last_name: 'Reader', password: 'password123' });
  await R('POST', '/api/login', { username: 'rita', password: 'password123' });
  assert.equal((await R('POST', `/api/docs/${d.id}/records-package`, {})).status, 403);
  const info = (await A('GET', `/api/docs/${d.id}`)).body.records;
  assert.equal(info.can.package, true); assert.equal(info.transfer.kept, 'Records Manager, memo 2027-04');
  if (!engine) return; // the rest needs Chromium and Ghostscript on this machine

  // one version as PDF/A
  const one = await R('GET', `/api/docs/${d.id}/versions/1/pdfa`, null, true);
  assert.equal(one.status, 200); const pdf = one.body.toString('latin1');
  assert.match(pdf, /^%PDF-/); assert.match(pdf, /pdfaid:part='2'/); assert.match(pdf, /GTS_PDFA1/);
  if (fs.existsSync('/usr/bin/pdftotext')) { // the text of the pages, when poppler is here to read it
    const tf = path.join(os.tmpdir(), `pact-r-${process.pid}.pdf`); fs.writeFileSync(tf, one.body);
    const txt = require('child_process').execFileSync('/usr/bin/pdftotext', [tf, '-']).toString(); fs.rmSync(tf);
    assert.match(txt, /Use the main talkgroup/); assert.ok(!txt.includes('555-0100'), 'rendered as the reader: department-only parts stay out');
  }
  // the package: PDF/A, data file, manifest whose checksums match
  const pk = await A('POST', `/api/docs/${d.id}/records-package`, {}, true);
  assert.equal(pk.status, 200);
  const f = unzip(pk.body), m = JSON.parse(f['Radio Procedures/manifest.json']);
  assert.deepEqual(m.files.map(x => x.name).sort(), ['data/Radio Procedures record.json', 'versions/Radio Procedures Edition 1.pdf']);
  for (const x of m.files) assert.equal(crypto.createHash('sha256').update(f['Radio Procedures/' + x.name]).digest('hex'), x.sha256);
  const data = JSON.parse(f['Radio Procedures/data/Radio Procedures record.json']);
  assert.equal(data.versions[0].content.secs[0].subs[0].blocks[0].text, 'Use the main talkgroup.');
  assert.equal(data.versions[0].content.secs[0].subs[1].blocks[0].text, 'Call 555-0100.', 'the admin sees department-only parts');
  assert.equal(data.department_only_parts, 'included');
  assert.ok(data.activity.some(a => a.action === 'doc.export_pdfa'), 'the PDF/A download was logged');
  assert.match(f['Radio Procedures/README.txt'].toString(), /PDF\/A-2b/);
  // without the data file, into the drop folder
  const fd = await A('POST', `/api/docs/${d.id}/records-package`, { to: 'folder', data: false });
  assert.equal(fd.status, 200); assert.match(fd.body.folder, /^ECC[\/\\]Radio Procedures records/);
  const z = unzip(fs.readFileSync(path.join(drop, fd.body.folder)));
  assert.ok(!Object.keys(z).some(k => k.includes('/data/')));
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(drop, fd.body.folder))).digest('hex'), fd.body.sha256);
});
