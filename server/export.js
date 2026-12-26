'use strict';
// Phase 4 (RM-32.5 groundwork): the PDF engine and the ways records leave PACT.
//  - PDF engine: a headless Chrome on the server opens #render-ID-vN as the person asking, lays out
//    the printed pages exactly as Print / PDF does (Paged.js), and saves them. Ghostscript then turns
//    that into PDF/A-2b, the archival PDF: fonts embedded, sRGB color, document info in XMP.
//  - Records package: one .zip with every version as PDF/A, an optional data file (the text and the
//    record around it as JSON), and a manifest with a SHA-256 checksum for each file.
//  - Drop folder: the same package saved into a folder on the server (RECORDS_DROP_DIR) that IT can
//    connect to the county's records system. The folder is set by IT, never typed into PACT.
//  - Kept in PACT: a records setting saying Records approved PACT holding the records itself.
// Nothing here bypasses access: the pages are rendered as the person asking, so department-only
// parts they can't see stay withheld (and the manifest says so).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { db } = require('./db');
const A = require('./access');

const now = () => new Date().toISOString();

/* ----- finding the tools ----- */
const CHROMES = ['/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
const chromePath = () => [process.env.PACT_CHROME, ...CHROMES].find(p => p && fs.existsSync(p)) || null;
const gsPath = () => [process.env.PACT_GS, '/usr/bin/gs', '/usr/local/bin/gs'].find(p => p && fs.existsSync(p)) || null;
function iccPath() {
  if (process.env.PACT_ICC && fs.existsSync(process.env.PACT_ICC)) return process.env.PACT_ICC;
  for (const root of ['/usr/share/ghostscript', '/usr/local/share/ghostscript']) {
    let vers = []; try { vers = fs.readdirSync(root); } catch (e) { continue; }
    for (const v of vers) for (const f of ['srgb.icc', 'default_rgb.icc']) { const p = path.join(root, v, 'iccprofiles', f); if (fs.existsSync(p)) return p; }
  }
  return null;
}
const dropDir = () => { const d = process.env.RECORDS_DROP_DIR; return d && fs.existsSync(d) ? d : null; };
const engine = () => ({ ok: !!(chromePath() && gsPath() && iccPath()), chrome: !!chromePath(), ghostscript: !!gsPath(), icc: !!iccPath() });

/* ----- render jobs: content the render page lays out in place of the version's own (a release
   copy with withheld parts already taken out on the server), for one user, for a few minutes ----- */
const JOBS = new Map();
function addJob(userId, content) {
  const t = crypto.randomBytes(18).toString('base64url');
  JOBS.set(t, { userId, content, exp: Date.now() + 10 * 60e3 });
  for (const [k, v] of JOBS) if (v.exp < Date.now()) JOBS.delete(k);
  return t;
}
/* ----- one render at a time: a long manual takes a while and Chrome is heavy ----- */
let queue = Promise.resolve();
const oneAtATime = fn => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

const run = (cmd, args, opt = {}) => new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 64 << 20, timeout: 180e3, ...opt }, (e, out, err) => e ? no(new Error((err || e.message).toString().slice(-600))) : ok(out)));

// The printed pages of one version, as the given person sees them, as a plain PDF.
async function renderPDF(userId, docId, version, title, port, job) {
  const exe = chromePath();
  if (!exe) throw Object.assign(new Error('The PDF engine isn’t installed on this server (no Chrome or Chromium found).'), { status: 503 });
  return oneAtATime(async () => {
    const puppeteer = require('puppeteer-core');
    // a short-lived session just for this render, removed afterwards
    const token = crypto.randomBytes(32).toString('base64url');
    await db('sessions').insert({ token, user_id: userId, expires_at: Date.now() + 10 * 60e3 });
    let browser;
    try {
      browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'] });
      const page = await browser.newPage();
      const base = `http://127.0.0.1:${port || Number(process.env.PORT || 7228)}`; // PACT itself, never over the network
      await page.setCookie({ name: 'pact_sid', value: token, url: base, httpOnly: true, sameSite: 'Strict' });
      await page.goto(`${base}/#render-${docId}-v${version}${job ? `-j${job}` : ''}`, { waitUntil: 'load', timeout: 60e3 });
      await page.waitForFunction('window.__pactRender', { timeout: 150e3, polling: 250 });
      const st = await page.evaluate('window.__pactRender');
      if (!String(st).startsWith('ok')) throw new Error(String(st).replace(/^error:\s*/, ''));
      await page.evaluate('document.fonts.ready');
      if (title) await page.evaluate(t => { document.title = t; }, title);
      return Buffer.from(await page.pdf({ preferCSSPageSize: true, printBackground: true, timeout: 150e3 }));
    } finally {
      if (browser) await browser.close().catch(() => {});
      await db('sessions').where({ token }).del();
    }
  });
}

// PDF/A-2b through Ghostscript, with the sRGB output intent and the title in the document info.
const psStr = s => '(' + String(s || '').replace(/[\\()]/g, m => '\\' + m).replace(/[^\x20-\x7e]/g, '?') + ')';
async function toPDFA(pdf, meta = {}) {
  const gs = gsPath(), icc = iccPath();
  if (!gs || !icc) throw Object.assign(new Error('The PDF engine isn’t fully installed on this server (Ghostscript or its color profile is missing).'), { status: 503 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-pdfa-'));
  try {
    const inp = path.join(dir, 'in.pdf'), out = path.join(dir, 'out.pdf'), def = path.join(dir, 'PDFA_def.ps');
    fs.writeFileSync(inp, pdf);
    fs.writeFileSync(def, `%!
/ICCProfile ${psStr(icc)} def
[ /Title ${psStr(meta.title)} /Author ${psStr(meta.author)} /Subject ${psStr(meta.subject)} /Creator (PACT) /DOCINFO pdfmark
[ /_objdef {icc_PDFA} /type /stream /OBJ pdfmark
[ {icc_PDFA} << /N 3 >> /PUT pdfmark
[ {icc_PDFA} ICCProfile (r) file /PUT pdfmark
[ /_objdef {OutputIntent_PDFA} /type /dict /OBJ pdfmark
[ {OutputIntent_PDFA} << /Type /OutputIntent /S /GTS_PDFA1 /DestOutputProfile {icc_PDFA} /OutputConditionIdentifier (sRGB) >> /PUT pdfmark
[ {Catalog} << /OutputIntents [ {OutputIntent_PDFA} ] >> /PUT pdfmark
`);
    await run(gs, ['-dPDFA=2', '-dBATCH', '-dNOPAUSE', '-dQUIET', '-dSAFER', `--permit-file-read=${icc}`, '-sColorConversionStrategy=RGB', '-sDEVICE=pdfwrite',
      '-dPDFACompatibilityPolicy=1', '-dEmbedAllFonts=true', `-sOutputFile=${out}`, def, inp]);
    return fs.readFileSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ----- a small .zip writer (stored, no compression: PDFs are compressed already) ----- */
function zip(files) {
  const parts = [], central = []; let off = 0;
  const d = new Date(), dosT = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), dosD = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), data = f.data, crc = zlib.crc32(data) >>> 0;
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(dosT, 10); h.writeUInt16LE(dosD, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    parts.push(h, name, data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(dosT, 12); c.writeUInt16LE(dosD, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(off, 42); central.push(c, name);
    off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}

// File names that survive every system: letters, digits, spaces and . _ -
const safe = s => String(s || '').normalize('NFKD').replace(/[^\w .-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'document';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const J = (s, d) => { try { return typeof s === 'string' ? JSON.parse(s) : (s == null ? d : s); } catch (e) { return d; } };

function mount(app, H) {
  const { wrap, need, fail, audit, ctxDoc } = H;
  H.dropDir = dropDir;
  H.pdfEngine = async () => engine();
  const pkgVersion = (() => { try { return require('../package.json').version; } catch (e) { return ''; } })();

  async function versionsOf(doc, which) {
    let q = db('doc_versions').where({ doc_id: doc.id }).orderBy('version');
    const rows = await q;
    return which ? rows.filter(v => which.includes(v.version)) : rows;
  }
  const edLabel = v => v.edition ? `Edition ${v.edition}${v.change_no ? `, Change ${v.change_no}` : ''}` : `Version ${v.version}`;

  async function versionPDFA(req, doc, v) {
    const t = `${doc.title} (${edLabel(v)})`, raw = await renderPDF(req.user.id, doc.id, v.version, t, req.socket.localPort);
    return toPDFA(raw, { title: t, author: require('./cfg').get('org_name') || 'PACT', subject: `PACT record: ${doc.title}, version ${v.version}${v.effective_on ? `, in effect ${v.effective_on}` : ''}` });
  }

  // Who can export the records package: the records people (site admins, the Records Manager and
  // those they name), the department's Records Liaison, and the document's approvers.
  async function mustExport(req, doc, acc) {
    const rc = await H.recordsCan(req.user);
    const liaison = (await db('departments').where({ id: doc.dept_id }).first() || {}).records_liaison === req.user.id;
    if (!(rc.records || liaison || acc.archive)) fail(403, 'Records packages are for the Records Manager, the department’s Records Liaison and the document’s approvers.');
  }

  app.get('/api/render-jobs/:t', wrap(async (req, res) => {
    const u = need(req), j = JOBS.get(req.params.t);
    if (!j || j.exp < Date.now() || j.userId !== u.id) fail(404, 'That page layout has expired.');
    res.json({ content: j.content });
  }));
  H.renderJob = addJob;
  H.renderPDF = renderPDF; H.toPDFA = toPDFA;
  /* one version as PDF/A: anyone who can read that version */
  app.get('/api/docs/:id/versions/:v/pdfa', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!acc.readPublished && !acc.readDraft) fail(403, 'You can’t read this document.');
    const v = (await versionsOf(doc, [Number(req.params.v)]))[0] || fail(404, 'There’s no such version.');
    const pdf = await versionPDFA(req, doc, v);
    await audit(req, doc.dept_id, 'doc.export_pdfa', `doc:${doc.id}`, { title: doc.title, version: v.version });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safe(`${doc.title} ${edLabel(v)}`)}.pdf"`);
    res.end(pdf);
  }));

  // The record around the text, for the data file.
  async function dataFile(req, doc, acc, versions) {
    const hide = !acc.seeRestricted;
    const filt = c => { const x = J(c, {}); return hide ? A.filterRestricted(x, acc.allowSubs, acc.onlySubs) : { content: x, hidden: new Set() }; };
    const users = new Map((await db('users').select('id', 'name')).map(u => [u.id, u.name]));
    const nm = id => id ? users.get(id) || `user ${id}` : null;
    const dept = await db('departments').where({ id: doc.dept_id }).first();
    const vs = versions.map(v => { const f = filt(v.content); return { version: v.version, label: edLabel(v), title: v.title || doc.title, note: v.note || '', published_at: v.published_at, published_by: nm(v.published_by),
      effective_on: v.effective_on, full_review: !!v.full_review, approvals: J(v.approvals, []), signed_copy_attached: !!v.signed_file, content: f.content, hidden: [...f.hidden] }; });
    const hidden = new Set(vs.flatMap(v => v.hidden));
    const memos = (await db('memos').where({ doc_id: doc.id }).orderBy('id')).map(m => ({ id: m.id, ...J(m.data, {}), created_by: nm(m.created_by), created_at: m.created_at }));
    const acks = await db('ack_reqs').where({ doc_id: doc.id }).orderBy('id');
    const ackPeople = acks.length ? await db('ack_people').whereIn('req_id', acks.map(a => a.id)) : [];
    return {
      format: 'PACT records data file', format_version: 1, pact_version: pkgVersion,
      exported_at: now(), exported_by: req.user.name,
      department_only_parts: hide ? 'withheld: the person who exported this can’t see them' : 'included',
      document: { id: doc.id, title: doc.title, type: doc.type, department: dept ? `${dept.code} ${dept.name}` : '', created_at: doc.created_at,
        archived_on: doc.archived_on || null, archive_reason: doc.archive_reason || null, non_record: !!doc.non_record },
      versions: vs.map(({ hidden: h, ...v }) => v),
      memos: hide ? A.filterMemos(memos, hidden) : memos,
      sign_offs: (await db('sub_reviews').where({ doc_id: doc.id }).orderBy('id')).map(r => ({ subsection: r.sub, reviewed_on: r.reviewed_on, by: nm(r.user_id), no_changes: !!r.no_changes })),
      acknowledgments: acks.map(a => ({ label: a.label, version: a.version, due_on: a.due_on, requested_by: nm(a.created_by), requested_at: a.created_at,
        people: ackPeople.filter(p => p.req_id === a.id).map(p => ({ name: p.acked_name || nm(p.user_id), acknowledged_at: p.acked_at || null })) })),
      meet_and_confer: (await db('labor_records').where({ doc_id: doc.id }).orderBy('id')).map(r => ({ version: r.version, memo: r.memo_no, kind: r.kind, unions: J(r.unions, []), dates: J(r.dates, {}), notes: r.notes, reason: r.reason, file: r.file_name, by: r.by_name, at: r.at })),
      releases: H.releasesOf ? (await H.releasesOf(doc.id)).map(({ file, ...r }) => r) : [],
      legal_holds: (await db('legal_holds').where({ doc_id: doc.id }).orderBy('id')).map(h => ({ ref: h.ref, reason: h.reason, placed_by: nm(h.placed_by), placed_at: h.placed_at, lifted_by: nm(h.lifted_by), lifted_at: h.lifted_at, lift_note: h.lift_note })),
      activity: (await db('audit').where({ target: `doc:${doc.id}` }).orderBy('id')).map(a => ({ at: a.at, by: nm(a.user_id), action: a.action, detail: J(a.detail, {}) })),
    };
  }

  async function buildPackage(req, doc, acc, opt = {}) {
    const S = await H.recordsSettings();
    const versions = await versionsOf(doc, opt.versions);
    if (!versions.length) fail(409, 'This document has no published versions to put in a package.');
    const base = safe(doc.title), files = [];
    for (const v of versions) files.push({ name: `${base}/versions/${safe(`${doc.title} ${edLabel(v)}`)}.pdf`, data: await versionPDFA(req, doc, v), what: `${edLabel(v)} as printed, PDF/A-2b` });
    // RM-31.5: release copies are records too, kept exactly as they went out
    const rels = H.releasesOf ? await H.releasesOf(doc.id) : [];
    for (const r of rels) if (fs.existsSync(r.file)) files.push({ name: `${base}/releases/${safe(`Release ${r.id}${r.request_no ? ' ' + r.request_no : ''} ${r.at.slice(0, 10)}`)}.pdf`, data: fs.readFileSync(r.file), what: `Release copy ${r.id} of version ${r.version}, as released${r.withheld.length ? ` (${r.withheld.length} part${r.withheld.length === 1 ? '' : 's'} withheld)` : ''}` });
    const withData = opt.data === undefined ? S.include_data : !!opt.data;
    if (withData) files.push({ name: `${base}/data/${base} record.json`, data: Buffer.from(JSON.stringify(await dataFile(req, doc, acc, versions), null, 2)), what: 'The text of every version and the record around it (sign-offs, memos, acknowledgments, meet and confer, legal holds, activity), as JSON' });
    const manifest = {
      package: 'PACT records package', document: doc.title, document_id: doc.id, exported_at: now(), exported_by: req.user.name, pact_version: pkgVersion,
      department_only_parts: acc.seeRestricted ? 'included' : 'withheld: the person who exported this can’t see them; the department’s Records Liaison can export a complete package',
      files: files.map(f => ({ name: f.name.slice(base.length + 1), bytes: f.data.length, sha256: sha(f.data), what: f.what })),
    };
    const txt = [`PACT records package: ${doc.title}`, `Exported ${manifest.exported_at} by ${req.user.name}`, `Department-only parts: ${manifest.department_only_parts}`, '',
      'Files (SHA-256 checksum, size, name):', ...manifest.files.map(f => `${f.sha256}  ${f.bytes}  ${f.name}`), '',
      'The PDFs are PDF/A-2b, the archival form of PDF. Each checksum lets Records confirm a file is exactly as PACT exported it.'].join('\r\n');
    files.push({ name: `${base}/manifest.json`, data: Buffer.from(JSON.stringify(manifest, null, 2)) }, { name: `${base}/README.txt`, data: Buffer.from(txt) });
    const stamp = now().slice(0, 10);
    return { name: `${safe(`${doc.title} records ${stamp}`)}.zip`, data: zip(files), manifest };
  }

  // The package, downloaded or saved into the drop folder
  app.post('/api/docs/:id/records-package', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    await mustExport(req, doc, acc);
    const b = req.body || {};
    const versions = Array.isArray(b.versions) && b.versions.length ? b.versions.map(Number).filter(Boolean) : undefined;
    const pkg = await buildPackage(req, doc, acc, { versions, data: b.data });
    if (H.notePackage) await H.notePackage(doc, sha(pkg.data));
    const to = b.to === 'folder' ? 'folder' : 'download';
    if (to === 'folder') {
      const S = await H.recordsSettings(), dir = dropDir();
      if (!S.drop_folder || !dir) fail(409, 'The drop folder isn’t turned on in records settings.');
      const dept = await db('departments').where({ id: doc.dept_id }).first();
      const sub = path.join(dir, safe(dept ? dept.code : 'PACT'));
      fs.mkdirSync(sub, { recursive: true });
      let file = path.join(sub, pkg.name), n = 1;
      while (fs.existsSync(file)) file = path.join(sub, pkg.name.replace(/\.zip$/, ` (${++n}).zip`));
      fs.writeFileSync(file, pkg.data);
      await audit(req, doc.dept_id, 'records.package', `doc:${doc.id}`, { title: doc.title, to: 'drop folder', file: path.relative(dir, file), sha256: sha(pkg.data), versions: pkg.manifest.files.length - 1 });
      return res.json({ ok: true, folder: path.relative(dir, file), sha256: sha(pkg.data) });
    }
    await audit(req, doc.dept_id, 'records.package', `doc:${doc.id}`, { title: doc.title, to: 'download', sha256: sha(pkg.data) });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${pkg.name}"`);
    res.end(pkg.data);
  }));
}

module.exports = { mount, zip, toPDFA, renderPDF, engine, safe, sha };
