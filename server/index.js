'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { db, migrate, DATA_DIR, baselineDate } = require('./db');
const cfg = require('./cfg');
const NM = require('./names');
const auth = require('./auth');
const VA = require('./viewas');
const { makeCtx, docAccess, deptPerms, can, isMember, deptsWith, roleMap, filterRestricted, visibleTo, filterMemos, today, actingFor, chainState, chainActor } = require('./access');
const { summary, PERMS } = require('./perms');
const changes = require('./changes');
const N = require('./notify');
const D = require('./drafts');
const B = require('./backup');

const PORT = Number(process.env.PORT || 7228);
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use('/api', express.json({ limit: '15mb' }));
app.use('/api', auth.loadUser);
app.use('/api', VA.layer);
app.use('/api', (req, res, next) => { N.noteOrigin(req); next(); });
app.use('/api', (req, res, next) => { cfg.ready().then(() => next(), () => next()); }); // RM-43: site settings loaded before use
// Requests that change data must carry this header. Browsers won't send a custom header
// cross-site without CORS approval, which blocks cross-site request forgery.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.get('X-PACT') !== '1') return res.status(403).json({ error: 'Missing request header.' });
  next();
});

const now = () => new Date().toISOString();
const uid = () => crypto.randomBytes(9).toString('base64url');
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const need = req => { if (!req.user) fail(401, 'Please sign in.'); return req.user; };
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

async function audit(req, deptId, action, target, detail) {
  // RM-28: while viewing as someone, it's the admin who did it
  const who = req.realUser || req.user;
  if (req.viewAs) detail = { ...(detail || {}), viewing_as: req.viewAs.name };
  await db('audit').insert({ at: now(), user_id: who ? who.id : null, dept_id: deptId || null, action, target: target || null, detail: detail ? JSON.stringify(detail).slice(0, 4000) : null });
}
// RM-47: first and last name from a form: first_name and last_name, or one "name" split at the last space
function nameInput(b) {
  let first, last;
  if (b.first_name !== undefined || b.last_name !== undefined) { first = str(b.first_name, 80); last = str(b.last_name, 80); }
  else { const p = NM.split(str(b.name, 160)); first = p.first.slice(0, 80); last = p.last.slice(0, 80); }
  if (!first || !last) fail(400, 'Enter the person’s first and last name.');
  return { first_name: first, last_name: last, name: NM.full(first, last).slice(0, 160), name_check: null };
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, first_name: u.first_name || '', last_name: u.last_name || '', preferred_name: u.preferred_name || '', shown: NM.shown(u), is_admin: !!u.is_admin, must_change: !!u.must_change, theme: u.theme || null, email: u.email || '', folds: (() => { try { return JSON.parse(u.folds || '{}') || {}; } catch (e) { return {}; } })() });
const docLink = (id, what) => `#doc-${id}${what ? '-' + what : ''}`;

function checkContent(c) {
  if (!c || typeof c !== 'object' || !Array.isArray(c.secs) || typeof c.meta !== 'object') fail(400, 'That isn’t valid manual content.');
  const clean = { ...c };
  delete clean.memos;
  // RM-14: the header lives outside the draft (docs.header). The draft's meta keeps only the first
  // section number, which renumbers sections and so goes through a draft like any other change.
  clean.meta = Number(c.meta.start) > 1 ? { start: Math.floor(Number(c.meta.start)) } : {};
  return clean;
}

/* ---------------- the header (RM-14) ----------------
   Layout, organization, document name, accent color, font, logo, approval line, contents, cover,
   back page, page numbers and the change-marking cut-offs: a setting of the document, not part of
   what it says. Changing it publishes nothing and applies at once to every view and printout. */
const { BUILTIN_HEADER } = require('./defaults');
const DEFAULT_KEYS = Object.keys(BUILTIN_HEADER); // what a department or county default can set
const TYPE_NAME = { sop: 'SOP', training: 'Training', reference: 'Reference', other: '' };
function cleanHeader(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) fail(400, 'That isn’t a valid header.');
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (k === 'start' || !/^[a-zA-Z]{1,20}$/.test(k)) continue;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = typeof v === 'string' ? v.slice(0, k === 'logo' ? 2.2e6 : 300) : v;
  }
  if (out.logo && !/^data:image\/(png|jpe?g|webp);base64,/.test(out.logo)) delete out.logo;
  return out;
}
const headerOf = doc => { try { return doc.header ? JSON.parse(doc.header) : null; } catch (e) { return null; } };
// Show a document's content with its current header, whatever version it is.
const withHeader = (doc, c) => { const h = headerOf(doc); if (!c || !h) return c; return { ...c, meta: { ...(c.meta || {}), ...h, start: (c.meta || {}).start } }; };
async function defaultHeader(deptId, type, q = db) {
  const row = await q('settings').where({ key: 'header_default' }).first();
  let county = {}; try { county = row && row.value ? JSON.parse(row.value) : {}; } catch (e) { county = {}; }
  const d = await q('departments').where({ id: deptId }).first();
  let dept = {}; try { dept = d && d.header_default ? JSON.parse(d.header_default) : {}; } catch (e) { dept = {}; }
  const pick = o => Object.fromEntries(Object.entries(o || {}).filter(([k]) => DEFAULT_KEYS.includes(k)));
  return { ...BUILTIN_HEADER, ...pick(county), ...pick(dept), org: d ? d.name : '', doc: TYPE_NAME[type] ?? '' };
}
const HEAD_LABEL = { glPlace: 'definitions and acronyms list', acrPage: 'separate acronym list', policy: 'policy header block', polNo: 'policy number', layout: 'layout', org: 'organization', doc: 'document name', accent: 'accent color', font: 'page font', logo: 'logo', logoMode: 'logo', appr: 'approval line', toc: 'table of contents',
  cover: 'cover page', coverTitle: 'cover title', coverSub: 'cover subtitle', back: 'blank back page', pgnum: 'page numbers', pgOf: '“of N”', coverDue: 'next review due on the cover', duplex: 'printed one- or double-sided', blankNote: '“intentionally left blank” on blank pages', subRight: 'each subsection on a right-hand page', chgAll: 'whole-paragraph shading cut-off', rwPct: '“rewritten” cut-off' };
function headerDiff(a, b) {
  const out = {};
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    const x = (a || {})[k], y = (b || {})[k];
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    out[k] = k === 'logo' ? { from: x ? 'a picture' : 'none', to: y ? 'a new picture' : 'none' } : { from: x ?? null, to: y ?? null };
  }
  return out;
}
// A version takes effect on its effective date (or right away if it has none).
// published_version = the version in effect today; latest_version = the newest approved one.
function versionState(d, rows) {
  const t = today();
  const mine = rows.filter(r => r.doc_id === d.id);
  const live = mine.filter(r => !r.effective_on || r.effective_on <= t).map(r => r.version);
  const latest = mine.length ? Math.max(...mine.map(r => r.version)) : null;
  d.latest_version = latest;
  d.published_version = live.length ? Math.max(...live) : null;
  const up = latest && latest !== d.published_version ? mine.find(r => r.version === latest) : null;
  d.upcoming = up ? { version: up.version, effective_on: up.effective_on } : null;
  return d;
}
async function getDoc(id, opts = {}) {
  const d = await db('docs').where({ id: Number(id) }).first();
  if (!d || (d.deleted_at && !opts.deleted)) fail(404, 'Document not found.');
  return versionState(d, await db('doc_versions').where({ doc_id: d.id }).select('doc_id', 'version', 'effective_on'));
}
const reviewsOf = d => { try { return JSON.parse(d.reviews || '{}') || {}; } catch (e) { return {}; } };
async function versionContent(docId, v) {
  const row = await db('doc_versions').where({ doc_id: docId, version: v }).first();
  return row ? JSON.parse(row.content) : null;
}
// Changed subsections in the draft compared with the newest approved version, with sign-off status.
async function reviewState(doc, draft, reviews) {
  const base = doc.latest_version ? await versionContent(doc.id, doc.latest_version) : { secs: [] };
  const rv = reviews || reviewsOf(doc);
  const list = changes.changedSubs(base, draft).map(c => {
    const r = rv[c.id];
    return { ...c, approved: !!(r && r.sig === c.sig), approved_by: r && r.sig === c.sig ? r.name : null };
  });
  return { base, list };
}
async function ctxDoc(req, id, cid) {
  need(req);
  const doc = await getDoc(id);
  const ctx = await makeCtx(req.user);
  const acc = docAccess(ctx, doc);
  // A review assignment lets someone read the draft it's on (the full draft, or one change draft),
  // never edit it, until the review closes.
  const asg = await db('assignments').where({ doc_id: doc.id, reviewer_id: req.user.id, change_id: cid ? Number(cid) : null }).whereIn('status', ['open', 'submitted']).first();
  if (asg) {
    acc.assignment = { ...asg, subs: JSON.parse(asg.subs) }; acc.any = true;
    // an expert review (RM-21.6) is of the published text; other reviews are of the draft
    if (asg.on_version) acc.readPublished = acc.readPublished || !!doc.published_version; else acc.readDraft = true;
  }
  if (!acc.any) fail(404, 'Document not found.');
  return { doc, ctx, acc };
}
/* ----- draft targets: the full draft, or one change draft (RM-10) -----
   Endpoints that work on "the draft" (save, send for approval, send back, sign off, reviews,
   suggestions, publish) take ?change=ID to work on a change draft instead. */
const SUB_STATE = { editing: 1, submitted: 1 };
async function target(doc, cid, opts = {}) {
  if (!cid) {
    return { kind: 'full', id: null, content: JSON.parse(doc.draft), rev: doc.draft_rev, state: doc.draft_state, submitted_by: doc.submitted_by, submitted_at: doc.submitted_at,
      state_note: doc.state_note, reviews: reviewsOf(doc), conflicts: D.J(doc.conflicts, []), title: doc.title, approvals: D.J(doc.approvals, []),
      set: f => db('docs').where({ id: doc.id }).update(mapFull(f)) };
  }
  const row = await db('change_drafts').where({ id: Number(cid), doc_id: doc.id }).first();
  if (!row) fail(404, 'Change draft not found.');
  const cd = D.parse(row);
  if (opts.open !== false && !SUB_STATE[cd.state]) fail(409, `This change draft was ${cd.state}.`);
  const base = doc.latest_version ? await versionContent(doc.id, doc.latest_version) : { meta: {}, secs: [], refs: [] };
  return { kind: 'change', id: cd.id, cd, base, covered: new Set(cd.subs), content: D.compose(base, cd), rev: cd.rev, state: cd.state, submitted_by: cd.submitted_by,
    submitted_at: cd.submitted_at, state_note: cd.state_note, reviews: cd.reviews, conflicts: cd.conflicts, title: cd.title, approvals: D.J(row.approvals, []),
    set: f => db('change_drafts').where({ id: cd.id }).update(mapChange(f, cd, base)) };
}
function mapFull(f) {
  const o = {};
  if (f.content !== undefined) o.draft = JSON.stringify(f.content);
  if (f.rev !== undefined) o.draft_rev = f.rev;
  if (f.state !== undefined) o.draft_state = f.state;
  if (f.reviews !== undefined) o.reviews = f.reviews ? JSON.stringify(f.reviews) : null;
  if (f.conflicts !== undefined) o.conflicts = f.conflicts && f.conflicts.length ? JSON.stringify(f.conflicts) : null;
  if (f.approvals !== undefined) o.approvals = f.approvals && f.approvals.length ? JSON.stringify(f.approvals) : null;
  ['submitted_by', 'submitted_at', 'state_note', 'updated_by', 'updated_at'].forEach(k => { if (f[k] !== undefined) o[k] = f[k]; });
  return o;
}
function mapChange(f, cd, base) {
  const o = {};
  if (f.content !== undefined) o.overlay = JSON.stringify(D.extract(f.content, cd, base));
  if (f.overlay !== undefined) o.overlay = JSON.stringify(f.overlay);
  ['rev', 'state', 'submitted_by', 'submitted_at', 'state_note', 'updated_by', 'updated_at', 'published_version', 'closed_at', 'title'].forEach(k => { if (f[k] !== undefined) o[k] = f[k]; });
  ['reviews', 'subs', 'places', 'base_sigs'].forEach(k => { if (f[k] !== undefined) o[k] = JSON.stringify(f[k] || (k === 'subs' ? [] : {})); });
  if (f.conflicts !== undefined) o.conflicts = f.conflicts && f.conflicts.length ? JSON.stringify(f.conflicts) : null;
  if (f.approvals !== undefined) o.approvals = f.approvals && f.approvals.length ? JSON.stringify(f.approvals) : null;
  return o;
}
const cidOf = req => (req.query.change || (req.body && req.body.change) ? Number(req.query.change || req.body.change) || null : null);
const docLinkC = (id, cid, what) => `#doc-${id}${cid ? '-c' + cid : ''}${what ? '-' + what : ''}`;
const dname = t => (t.kind === 'change' ? `the change draft “${t.title}”` : 'this draft');

async function openChanges(doc) {
  const rows = await db('change_drafts').where({ doc_id: doc.id }).whereIn('state', ['editing', 'submitted']).orderBy('id');
  const nm = await names(rows.flatMap(r => [r.created_by, r.submitted_by]));
  return rows.map(r => ({ id: r.id, title: r.title, subs: JSON.parse(r.subs), state: r.state, created_by: nm[r.created_by] || '', created_at: r.created_at, submitted_by: nm[r.submitted_by] || null,
    conflicts: D.J(r.conflicts, []).length, memo_id: r.memo_id, from_full: !!r.from_full, sec_id: r.sec_id || null, parent_id: r.parent_id || null, new_subs: Object.entries(D.J(r.base_sigs, {})).filter(([, v]) => v === 'new').map(([k]) => k) }));
}

/* ----- editions and dates (RM-11) ----- */
// The day a version was published, in the server's time zone (TZ), not UTC: published in the evening
// in Denver is still that day, not the next.
const localDay = iso => { const t = new Date(iso); if (isNaN(t)) return String(iso).slice(0, 10); const p = n => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; };
const vday = r => r.effective_on || localDay(r.published_at);
const addMonths = (d, n) => { const t = new Date(d + 'T12:00:00Z'); const day = t.getUTCDate(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + n); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(day, last)); return t.toISOString().slice(0, 10); };
// Dates for the cover, as of version v: Adopted, Last reviewed (the start of the current
// edition), Last changed (the newest version that changed something), and Next review due.
async function docDates(doc, v) {
  if (!v) return null;
  const rows = await db('doc_versions').where({ doc_id: doc.id }).andWhere('version', '<=', v).orderBy('version').select('version', 'edition', 'change_no', 'effective_on', 'published_at', 'changed', 'full_review', 'title', 'published_by', 'published_for');
  if (!rows.length) return null;
  const cur = rows[rows.length - 1];
  const start = [...rows].reverse().find(r => r.change_no === 0) || rows[0];
  const changed = [...rows].reverse().find(r => r.changed !== 0) || rows[0];
  const reviewed = vday(start), m = doc.review_months || 0;
  return { edition: cur.edition || 1, change_no: cur.change_no || 0, edition_start: start.version, adopted: doc.adopted_on || vday(rows[0]), last_reviewed: reviewed,
    last_changed: vday(changed), next_due: m ? addMonths(reviewed, m) : null, review_months: m, effective: vday(cur),
    approved_by: (await namesAt([cur.published_for || cur.published_by], cur.published_at))[cur.published_for || cur.published_by] || '' };
}
async function nextNumbers(doc, fullReview) {
  const last = doc.latest_version ? await db('doc_versions').where({ doc_id: doc.id, version: doc.latest_version }).first() : null;
  if (!last) return { edition: 1, change_no: 0 };
  return fullReview ? { edition: (last.edition || 1) + 1, change_no: 0 } : { edition: last.edition || 1, change_no: (last.change_no || 0) + 1 };
}
const enumLabel = (e, c) => `Edition ${e}, Change ${c}`;

// RM-30: was a memo in effect on day D? From its issue date, until it expired or was decided
// (adopted, rescinded or its expiry confirmed); a decision takes effect that day.
const memoOn = (m, D) => !!m.date && m.date <= D && (!m.expires || D <= m.expires) && (!m.closed || D < m.closed);
// RM-30: the version in effect on day D: the newest one that had taken effect by then
async function versionOn(doc, D) {
  const rows = await db('doc_versions').where({ doc_id: doc.id }).select('version', 'effective_on', 'published_at');
  if (!rows.length) fail(404, 'Nothing has been published yet.');
  const by = rows.filter(r => vday(r) <= D);
  if (!by.length) { const first = rows.map(vday).sort()[0]; fail(404, `No version of this document was in effect on ${fmtDay(D)}. The first one in PACT took effect on ${fmtDay(first)}.`); }
  return Math.max(...by.map(r => r.version));
}
const fmtDay = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? new Date(+m[1], m[2] - 1, +m[3]).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : String(d || ''); };
async function memosOf(docId) {
  return (await db('memos').where({ doc_id: docId }).orderBy('created_at', 'desc')).map(r => ({ ...JSON.parse(r.data), id: r.id }));
}
// RM-47.4: a person's name as it was at a moment (records show the name used at the time).
// Returns (id, at) => name; without history (or without a time) it's the current name.
async function nameHist(ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return () => '';
  const cur = Object.fromEntries((await db('users').whereIn('id', list).select('id', 'name')).map(r => [r.id, r.name]));
  const h = await db('name_history').whereIn('user_id', list).orderBy('since').orderBy('id');
  return (id, at) => {
    if (!id) return '';
    const rs = h.filter(x => x.user_id === id);
    if (!rs.length || !at) return cur[id] || '';
    let n = rs[0].name; for (const r of rs) { if (r.since <= at) n = r.name; else break; }
    return n;
  };
}
async function namesAt(ids, at) { const f = await nameHist(ids); return Object.fromEntries([...new Set(ids.filter(Boolean))].map(id => [id, f(id, at)])); }
async function names(ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return {};
  const rows = await db('users').whereIn('id', list).select('id', 'name');
  return Object.fromEntries(rows.map(r => [r.id, r.name]));
}

/* ---------------- setup, sign in ---------------- */
app.get('/api/setup', wrap(async (req, res) => {
  const n = await db('users').count({ c: '*' }).first();
  res.json({ needed: Number(n.c) === 0 });
}));

app.post('/api/setup', wrap(async (req, res) => {
  const n = await db('users').count({ c: '*' }).first();
  if (Number(n.c) > 0) fail(409, 'PACT is already set up.');
  const b = req.body || {};
  const username = str(b.username, 80).toLowerCase(), code = str(b.deptCode, 20).toUpperCase(), dname = str(b.deptName, 200);
  if (!username || !code || !dname) fail(400, 'Fill in every field.');
  const nm = nameInput(b);
  const p = auth.passwordProblem(b.password); if (p) fail(400, p);
  let userId;
  await db.transaction(async trx => {
    [userId] = (await trx('users').insert({ username, ...nm, pass_hash: auth.hashPassword(b.password), is_admin: true, created_at: now() }).returning('id')).map(r => r.id ?? r);
    const [deptId] = (await trx('departments').insert({ code, name: dname, created_at: now() }).returning('id')).map(r => r.id ?? r);
    await trx('memberships').insert({ user_id: userId, dept_id: deptId, role: 'admin' });
    await trx('member_roles').insert({ user_id: userId, dept_id: deptId, role_id: (await trx('roles').where({ key: 'admin' }).first()).id, added_at: now() });
    if (b.sample && b.sample.content) await createDoc(trx, { userId, deptId, title: str(b.sample.title) || 'Sample document', type: ['sop', 'policy', 'training', 'reference', 'other'].includes(b.sample.type) ? b.sample.type : 'other', visibility: 'all', content: b.sample.content });
  });
  // RM-49.3: the organization's name, then the rest of first-run setup in PACT
  if (str(b.org_name, 120)) await require('./cfg').save({ org_name: str(b.org_name, 120) });
  await N.putSetting('first_run', { done: false, at: now() });
  req.user = { id: userId };
  await audit(req, null, 'setup', username);
  await auth.startSession(res, userId);
  res.json({ ok: true });
}));

app.post('/api/login', wrap(async (req, res) => {
  const username = str(req.body && req.body.username, 80).toLowerCase();
  const key = username + '|' + req.ip;
  if (auth.loginBlocked(key)) fail(429, 'Too many tries. Wait 15 minutes and try again.');
  const u = await db('users').where({ username, active: true }).first();
  if (!u || !auth.checkPassword(String(req.body.password || ''), u.pass_hash)) {
    auth.noteFail(key);
    if (u) {
      // Tell the person once after 5 failed sign-ins in a row (it resets when they sign in).
      const n = (u.failed_logins || 0) + 1;
      await db('users').where({ id: u.id }).update({ failed_logins: n });
      if (n === 5) await N.notify(u.id, { cat: 'account', kind: 'account.failed', security: true, title: 'Someone tried and failed to sign in to your PACT account 5 times',
        body: 'If this wasn’t you, change your password (Account → Change password), or ask an administrator to.', link: '#account' });
    }
    fail(401, 'That username and password don’t match.');
  }
  auth.clearFails(key);
  if (u.failed_logins) await db('users').where({ id: u.id }).update({ failed_logins: 0 });
  await auth.startSession(res, u.id);
  req.user = u;
  await audit(req, null, 'login', u.username);
  res.json({ ok: true });
}));

// RM-49.1: the logo older documents fall back to on a site that had it (empty elsewhere)
app.get('/api/legacy-logo', wrap(async (req, res) => { need(req); const v = await N.getSetting('legacy_logo'); res.set('Cache-Control', 'private, max-age=86400'); res.json({ logo: typeof v === 'string' ? v : '' }); }));
app.post('/api/logout', wrap(async (req, res) => { if (req.viewAs) await VA.end({ id: req.viewAs.id, admin_id: req.realUser.id, user_id: req.viewAs.user_id }, 'signed out'); await auth.endSession(req, res); res.json({ ok: true }); }));

// RM-28: while a department admin views as someone, how many documents that person can open only
// because of another department (left out of what the admin sees).
async function outsideCount(req, ctx) {
  if (!req.viewAs || !req.viewAs.scoped) return 0;
  const { __scope, ...plain } = req.user;
  const full = await makeCtx(plain);
  const docs = await db('docs').whereNull('deleted_at').select('id', 'dept_id', 'visibility', 'type', 'published_version');
  return docs.filter(d => docAccess(full, d).any && !docAccess(ctx, d).any).length;
}

app.get('/api/me', wrap(async (req, res) => {
  const u = need(req);
  const ctx = await makeCtx(u);
  const depts = await db('departments').whereNull('retired_at').orderBy('code').select('id', 'code', 'name', 'grant_role', 'logo_at', 'union_ids', 'practice', 'practice_of', 'practice_clean_days', db.raw('case when logo is null then 0 else 1 end as has_logo'));
  const county = await db('settings').where({ key: 'county_logo' }).first();
  const pending = await db('access_requests').where({ user_id: u.id, status: 'pending' }).select('dept_id');
  const can = await grantDepts(req);
  const waiting = can.length ? await db('access_requests').whereIn('dept_id', can).andWhere({ status: 'pending' }).select('dept_id') : [];
  const R = await roleMap();
  res.json({
    user: publicUser(u),
    depts: depts.map(d => { const P = deptPerms(ctx, d.id), mem = isMember(ctx, d.id); return { id: d.id, code: d.code, name: d.name,
      // RM-23: what they can do there, and the roles that give it. role is a one-word summary for display.
      perms: [...P], roles: [...new Set(ctx.roleIds[d.id] || [])].map(id => R.get(id)).filter(Boolean).map(r => ({ id: r.id, key: r.key, name: r.name })),
      member: mem, role: u.is_admin ? 'admin' : mem ? summary(P) : null, grant: ctx.grants[d.id] || null, pending: pending.some(p => p.dept_id === d.id),
      grant_role: d.grant_role || 'approver', can_grant: can.includes(d.id), requests_waiting: waiting.filter(w => w.dept_id === d.id).length,
      // RM-48: practice departments, and whether this person has a role there (not just site admin)
      practice: !!d.practice, practice_of: d.practice_of || null, practice_clean_days: d.practice_clean_days || null, has_role: !!(ctx.roleIds[d.id] || []).length,
      logo_v: d.has_logo ? d.logo_at : null, union_ids: (() => { try { return JSON.parse(d.union_ids || '[]'); } catch (e) { return []; } })() }; }),
    requests_waiting: waiting.length, perms: PERMS, records: await H.recordsCan(u), cfg: cfg.pick(cfg.CLIENT),
    county_logo_v: county && county.value ? county.updated_at : null,
    first_run: req.user.is_admin && H.firstRunPending ? await H.firstRunPending() : false, // RM-49.3
    reg_note: req.user.is_admin && H.registration ? await H.registration.reminder() : null, // RM-49.8
    view_as: req.viewAs ? { ...req.viewAs, outside: await outsideCount(req, ctx) } : null,
    doc_types: H.docTypes ? await H.docTypes() : [],
  });
}));

// RM-47.5: the person's own preferred name, for everyday use (official records keep the legal name)
app.put('/api/me/name', wrap(async (req, res) => {
  const u = need(req), p = str(req.body.preferred_name, 80) || null;
  if (p && /[<>@]/.test(p)) fail(400, 'Use just a name.');
  if (p === (u.preferred_name || null)) return res.json({ ok: true });
  await db('users').where({ id: u.id }).update({ preferred_name: p });
  await audit(req, null, 'user.preferred', u.username, { preferred_name: p, was: u.preferred_name || null });
  res.json({ ok: true, shown: NM.shown({ ...u, preferred_name: p }) });
}));
app.put('/api/me/prefs', wrap(async (req, res) => {
  const u = need(req), theme = req.body.theme, folds = req.body.folds, up = {};
  if (theme !== undefined) {
    if (!['light', 'dark', null, ''].includes(theme)) fail(400, 'Choose light, dark or automatic.');
    up.theme = theme || null;
  }
  // RM-40: { "d12": true } folds department 12's list; only what the person changed is kept
  if (folds !== undefined) {
    if (!folds || typeof folds !== 'object' || Array.isArray(folds)) fail(400, 'Folds must be a list of lists and whether each is folded.');
    const clean = {};
    for (const [k, v] of Object.entries(folds).slice(0, 500)) if (/^[\w-]{1,40}$/.test(k) && typeof v === 'boolean') clean[k] = v;
    up.folds = JSON.stringify(clean);
  }
  if (Object.keys(up).length) await db('users').where({ id: u.id }).update(up);
  res.json({ ok: true, theme: up.theme !== undefined ? up.theme : u.theme || null });
}));

app.post('/api/me/password', wrap(async (req, res) => {
  const u = need(req);
  if (!auth.checkPassword(String(req.body.current || ''), u.pass_hash)) fail(400, 'Your current password isn’t right.');
  const p = auth.passwordProblem(req.body.password); if (p) fail(400, p);
  await db('users').where({ id: u.id }).update({ pass_hash: auth.hashPassword(req.body.password), must_change: false });
  await audit(req, null, 'password.change', u.username);
  await N.notify(u.id, { cat: 'account', kind: 'account.password', security: true, title: 'Your PACT password was changed', body: 'If you didn’t change it, tell an administrator right away.', link: '#account' });
  res.json({ ok: true });
}));

/* ---------------- documents ---------------- */
async function createDoc(trx, { userId, deptId, title, type, visibility, content, keepHeader }) {
  const memos = Array.isArray(content.memos) ? content.memos : [];
  // RM-14.5: every new document starts from its department's default header (or the county's).
  // A .json file keeps its own header only if the person chose that.
  const header = keepHeader && content.meta ? { ...(await defaultHeader(deptId, type, trx)), ...cleanHeader(content.meta) } : await defaultHeader(deptId, type, trx);
  const clean = checkContent(content);
  const [docId] = (await trx('docs').insert({ dept_id: deptId, title, type, visibility, draft: JSON.stringify(clean), header: JSON.stringify(header), created_by: userId, created_at: now(), updated_by: userId, updated_at: now() }).returning('id')).map(r => r.id ?? r);
  for (const m of memos) {
    const { id, ...data } = m;
    await trx('memos').insert({ id: str(id, 40) || uid(), doc_id: docId, data: JSON.stringify(data), created_by: userId, created_at: now() });
  }
  return docId;
}

app.get('/api/docs', wrap(async (req, res) => {
  need(req);
  const ctx = await makeCtx(req.user);
  // RM-32.4: archived documents are listed only on the Archived page (?archived=1)
  const arch = req.query.archived === '1';
  const rows = await db('docs').join('departments', 'docs.dept_id', 'departments.id').whereNull('docs.deleted_at')
    .where(w => (arch ? w.whereNotNull('docs.archived_at') : w.whereNull('docs.archived_at')))
    .select('docs.id', 'docs.dept_id', 'docs.title', 'docs.type', 'docs.visibility', 'docs.draft_state', 'docs.published_version', 'docs.updated_at', 'docs.agr_union_id', 'docs.archived_at', 'docs.archived_on', 'docs.archive_reason', 'departments.code as dept_code', 'departments.name as dept_name')
    .orderBy(['departments.code', 'docs.title']);
  const vrows = rows.length ? await db('doc_versions').whereIn('doc_id', rows.map(r => r.id)).select('doc_id', 'version', 'effective_on') : [];
  rows.forEach(d => versionState(d, vrows));
  const out = [];
  for (const d of rows) {
    const a = docAccess(ctx, d);
    if (!a.member) { delete d.upcoming; delete d.latest_version; }
    if (a.any) out.push({ ...d, can: { edit: a.edit, approve: a.approve, own: a.ownApprove, delete: a.delete, readDraft: a.readDraft, readPublished: a.readPublished, delegated: a.delegatedFor.length ? a.delegatedFor.map(x => x.name) : undefined } });
  }
  const memoCounts = {};
  if (out.length) {
    const ms = await db('memos').whereIn('doc_id', out.map(d => d.id)).select('doc_id', 'data');
    ms.forEach(m => { const d = JSON.parse(m.data); if (!d.state) memoCounts[m.doc_id] = (memoCounts[m.doc_id] || 0) + 1; });
  }
  res.json(out.map(d => ({ ...d, open_memos: memoCounts[d.id] || 0 })));
}));

app.post('/api/docs', wrap(async (req, res) => {
  need(req);
  const b = req.body || {};
  const deptId = Number(b.dept_id);
  const ctx = await makeCtx(req.user);
  if (!can(ctx, deptId, 'edit')) fail(403, 'You need to be able to edit in that department.');
  if (b.type === 'agreement') fail(400, 'Agreements are brought in from the Agreements page.');
  const T = await H.docType(b.type, deptId);
  const type = T ? T.key : 'sop';
  const visibility = b.visibility === 'department' || b.visibility === 'all' ? b.visibility : (T && T.visibility) || 'all';
  const title = str(b.title) || 'Untitled document';
  const content = b.content || { meta: b.meta || {}, secs: [], refs: [] };
  let id;
  await db.transaction(async trx => { id = await createDoc(trx, { userId: req.user.id, deptId, title, type, visibility, content, keepHeader: !!b.keep_header }); });
  // RM-34: a type whose template has the policy header block starts with it, in place of a cover and contents
  const tpl = T && D.J(T.template, null);
  if (tpl && tpl.policy && !b.keep_header) {
    const row = await db('docs').where({ id }).first();
    await db('docs').where({ id }).update({ header: JSON.stringify({ ...D.J(row.header, {}), policy: true, cover: false, toc: false }) });
  }
  await audit(req, deptId, 'doc.create', `doc:${id}`, { title, type, visibility });
  res.json({ id });
}));

app.get('/api/docs/:id', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, ctx, acc } = await ctxDoc(req, req.params.id, cid);
  let chain = null;
  let view = req.query.view === 'published' || !acc.readDraft ? 'published' : cid ? 'change' : 'draft';
  if (req.query.version) view = 'version';
  // RM-30: in effect on a date
  let on = null;
  if (req.query.on !== undefined) {
    on = String(req.query.on);
    if (!isDate(on)) fail(400, 'Pick a date.');
    if (on > today() && !acc.member) fail(400, 'Pick today or an earlier date.');
    req.query.version = String(await versionOn(doc, on)); view = 'version';
  }
  let content, version = null, versionInfo = null, base = null, review = null, change = null, conflicts = null;
  if (view === 'draft' || view === 'change') {
    const t = await target(doc, view === 'change' ? cid : null, { open: false });
    content = t.content;
    if (acc.member || acc.readDraft) chain = await chainView(doc, t, ctx, acc);
    const rs = await reviewState(doc, content, t.reviews);
    base = rs.base; review = acc.edit || acc.approve ? rs.list : null;
    conflicts = acc.edit || acc.approve ? t.conflicts : null;
    if (t.kind === 'change') {
      const cd = t.cd, nm = await names([cd.created_by, cd.submitted_by]);
      let memo = null;
      if (cd.memo_id) { const m = await db('memos').where({ id: cd.memo_id, doc_id: doc.id }).first(); if (m) memo = { ...JSON.parse(m.data), id: m.id }; }
      change = { id: cd.id, title: cd.title, subs: cd.subs, state: cd.state, rev: cd.rev, from_full: !!cd.from_full, parent_id: cd.parent_id || null, created_by: nm[cd.created_by] || '', created_at: cd.created_at,
        submitted_by: nm[cd.submitted_by] || null, submitted_at: cd.submitted_at, state_note: cd.state_note, memo, published_version: cd.published_version,
        new_subs: cd.subs.filter(id => cd.base_sigs[id] === 'new') };
    }
  } else {
    const v = view === 'version' ? Number(req.query.version) : doc.published_version;
    if (!v) fail(404, 'This document hasn’t taken effect yet.');
    if (v > (doc.published_version || 0) && !acc.member) fail(404, 'Version not found.');
    const row = await db('doc_versions').where({ doc_id: doc.id, version: v }).first();
    if (!row) fail(404, 'Version not found.');
    content = JSON.parse(row.content); version = v;
    const nm = await namesAt([row.published_by, row.published_for], row.published_at);
    versionInfo = { version: v, published_at: row.published_at, effective_on: row.effective_on, published_by: pubBy(row, nm), note: row.note,
      edition: row.edition || 1, change_no: row.change_no || 0, title: row.title, full_review: !!row.full_review };
  }
  let memos = await memosOf(doc.id);
  let filtered = false;
  {
    const extra = acc.assignment && (view === 'draft' || view === 'change' || acc.assignment.on_version) ? acc.assignment.subs : [];
    const f = visibleTo(acc, content, extra);
    if (f.filtered) { content = f.content; memos = filterMemos(memos, f.hidden); filtered = true; if (base) base = visibleTo(acc, base, extra).content; }
  }
  const dept = await db('departments').where({ id: doc.dept_id }).first();
  let assignment = null;
  if (acc.assignment && (acc.assignment.on_version ? view === 'published' : view === 'draft' || view === 'change')) {
    const a = acc.assignment, by = await names([a.assigned_by]);
    assignment = { id: a.id, subs: a.subs, due_on: a.due_on, note: a.note, status: a.status, include_sugg: !!a.include_sugg, expert: !!a.expert_id, on_version: a.on_version || null, report: a.report ? JSON.parse(a.report) : null, submitted_at: a.submitted_at, assigned_by: by[a.assigned_by] || '' };
  }
  const nm = await names([doc.submitted_by, doc.updated_by]);
  res.json({
    doc: { id: doc.id, title: doc.title, type: doc.type, visibility: doc.visibility, dept_id: doc.dept_id, dept_code: dept.code, dept_name: dept.name, practice: !!dept.practice, published_version: doc.published_version,
      latest_version: acc.member || acc.assignment ? doc.latest_version : undefined, upcoming: acc.member ? doc.upcoming : undefined,
      draft_state: acc.readDraft ? doc.draft_state : undefined, state_note: acc.readDraft ? doc.state_note : undefined,
      submitted_by: acc.readDraft ? nm[doc.submitted_by] || null : undefined, submitted_at: acc.readDraft ? doc.submitted_at : undefined,
      updated_at: acc.readDraft ? doc.updated_at : undefined, updated_by: acc.readDraft ? nm[doc.updated_by] || null : undefined,
      baseline_fixable: acc.approve && view === 'draft' ? await baselineFixable(doc) : undefined },
    on: on ? { date: on, memos: memos.filter(m => memoOn(m, on)).map(m => m.id) } : undefined,
    view, version, versionInfo, rev: view === 'draft' ? doc.draft_rev : view === 'change' ? change.rev : null, base, review, assignment, change, conflicts,
    union: acc.member || acc.docRole || acc.approve ? await H.unionShop(doc.dept_id) : null,
    agreement: await H.agreementInfo(req, doc, acc),
    records: await H.recordsInfo(req, doc, acc),
    can: { edit: acc.edit && (view === 'draft' ? doc.draft_state === 'editing' : view === 'change' ? change.state === 'editing' : false), approve: acc.approve, delete: acc.delete, settings: acc.settings, readDraft: acc.readDraft, memos: acc.memoWrite, memo_decide: acc.memoDecide, suggestions: acc.suggestions, reviews: acc.reviews, decide: acc.approve, member: acc.member,
      assign: acc.reviews && (view === 'draft' || (view === 'change' && SUB_STATE[change.state])), changes: acc.edit && !!doc.latest_version, people: acc.people, correct: !!acc.correct, labor: !H.isAgreement(doc) && await H.laborCan(req, doc, acc), acks: (acc.approve || acc.people) && !!(await db('ack_reqs').where({ doc_id: doc.id }).first()), acting_for: !acc.ownApprove && acc.delegatedFor.length ? acc.delegatedFor[0].name : null },
    dates: await docDates(doc, view === 'draft' || view === 'change' ? doc.latest_version : version),
    changes: acc.member ? await openChanges(doc) : undefined,
    review_months: doc.review_months, adopted_on: acc.settings ? doc.adopted_on : undefined,
    filtered, content: withHeader(doc, content), memos, chain,
    can_header: acc.header,
    shared: acc.onlySubs ? 'parts' : acc.share && !acc.member && !acc.docRole ? 'whole' : null,
    coverage: acc.edit && !acc.assignment ? await H.coverage(doc) : undefined,
    following: !!(await db('follows').where({ doc_id: doc.id, user_id: req.user.id }).first()),
    pinned: !!(await db('pins').where({ doc_id: doc.id, user_id: req.user.id }).first()),
    suggestions: await suggestionsFor(req, doc, acc, view),
    can_suggest: !!acc.suggest,
  });
}));

// RM-30: printing or saving a copy as it stood on a date is recorded in the activity log
app.post('/api/docs/:id/printed-on', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.readPublished && !acc.member) fail(403, 'You can’t read this document.');
  const on = String(req.body.on || '');
  if (!isDate(on)) fail(400, 'Pick a date.');
  const v = await versionOn(doc, on);
  await audit(req, doc.dept_id, 'doc.print_on', `doc:${doc.id}`, { title: doc.title, on, version: v });
  res.json({ ok: true, version: v });
}));

app.put('/api/docs/:id/draft', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access to change this document.');
  const t = await target(doc, cid);
  if (t.state !== 'editing') fail(423, `${t.kind === 'change' ? 'This change draft' : 'This draft'} is waiting for approval and can’t be changed. An approver can send it back for more edits.`);
  const content = checkContent(req.body.content);
  const rev = Number(req.body.rev);
  // a Section sent for approval on its own is locked in the full draft until it's decided
  if (t.kind === 'full') {
    const S = await sentSubs(doc);
    for (const [id, cd] of Object.entries(S)) {
      const was = D.findSub(t.content, id), nu = D.findSub(content, id);
      if (was && (!nu || !D.same(was.u, nu.u))) fail(423, `“${was.u.title}” is waiting for approval in ${cd.title}. Take it back into the draft to change it.`);
    }
  }
  const n = t.kind === 'full'
    ? await db('docs').where({ id: doc.id, draft_rev: rev }).update({ draft: JSON.stringify(content), draft_rev: rev + 1, updated_by: req.user.id, updated_at: now() })
    : await db('change_drafts').where({ id: t.id, rev }).update({ ...mapChange({ content }, t.cd, t.base), rev: rev + 1, updated_by: req.user.id, updated_at: now() });
  if (!n) {
    const cur = t.kind === 'full' ? await db('docs').where({ id: doc.id }).first() : await db('change_drafts').where({ id: t.id }).first();
    const nm = await names([cur.updated_by]);
    return res.status(409).json({ error: `${nm[cur.updated_by] || 'Someone'} saved changes to this draft after you opened it. Reload to get their changes before you continue.`, rev: cur.draft_rev || cur.rev });
  }
  res.json({ rev: rev + 1 });
}));

app.put('/api/docs/:id/settings', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  // A delegate (RM-21.9) approves and publishes; settings stay with the document's own approvers.
  if (!acc.settings) fail(403, 'You need Document settings to change these.');
  const up = {};
  if (req.body.title !== undefined) up.title = str(req.body.title) || doc.title;
  if (doc.archived_at) fail(409, 'This document is archived, so it’s read-only. Bring it back to change its settings.');
  if (['all', 'department'].includes(req.body.visibility) && doc.type !== 'agreement') up.visibility = req.body.visibility;
  if (req.body.type !== undefined && req.body.type !== doc.type && doc.type !== 'agreement') { const T = await H.docType(req.body.type, doc.dept_id); if (!T) fail(400, 'That document type isn’t available in this department.'); up.type = T.key; }
  if (req.body.review_months !== undefined) { const m = parseInt(req.body.review_months, 10); if (![0, 6, 12, 24, 36, 60].includes(m)) fail(400, 'Pick a review cycle from the list.'); up.review_months = m; }
  if (req.body.adopted_on !== undefined) { if (req.body.adopted_on && !isDate(req.body.adopted_on)) fail(400, 'The adopted date isn’t a date.'); up.adopted_on = req.body.adopted_on || null; }
  if (!Object.keys(up).length) return res.json({ ok: true });
  await db('docs').where({ id: doc.id }).update(up);
  await audit(req, doc.dept_id, 'doc.settings', `doc:${doc.id}`, up);
  res.json({ ok: true });
}));

// Deleting a document moves it to the recycle bin (RM-07): nobody can open it, and a department
// admin can restore it for 30 days. After that it's removed for good: its draft, every version,
// change drafts, memos, reviews, suggestions and uploaded files. The activity log keeps a record.
// Department admins only, and they must type the title to confirm.
const binDays = () => cfg.get('bin_days'); // RM-43: a setting (default 30)
app.delete('/api/docs/:id', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.delete) fail(403, 'You need Delete and restore to delete a document.');
  if (String(req.body.confirm || '').trim() !== doc.title.trim()) fail(400, 'Type the document’s title exactly to confirm.');
  await H.mayDelete(doc); // RM-32.3: a county record (ever published) is archived, not deleted; nothing on legal hold
  const reason = str(req.body.reason, 500);
  await db('docs').where({ id: doc.id }).update({ deleted_at: now(), deleted_by: req.user.id, delete_reason: reason || null });
  await audit(req, doc.dept_id, 'doc.delete', `doc:${doc.id}`, { title: doc.title, reason: reason || undefined, bin: true });
  res.json({ ok: true, purge_on: addDays(today(), binDays()) });
}));
// The recycle bin: deleted documents in departments where you're an admin (all of them for site admins).
app.get('/api/recycle', wrap(async (req, res) => {
  need(req);
  const ctx = await makeCtx(req.user);
  const rows = await db('docs').join('departments', 'docs.dept_id', 'departments.id').whereNotNull('docs.deleted_at')
    .select('docs.id', 'docs.title', 'docs.dept_id', 'docs.deleted_at', 'docs.deleted_by', 'docs.delete_reason', 'departments.code as dept_code').orderBy('docs.deleted_at', 'desc');
  const mine = rows.filter(d => can(ctx, d.dept_id, 'delete'));
  const nm = await names(mine.map(d => d.deleted_by));
  const recs = await db('docs').whereIn('id', mine.map(d => d.id)).select('id', 'published_version', 'non_record');
  const isRec = Object.fromEntries(recs.map(d => [d.id, H.isRecord(d)]));
  res.json(mine.map(d => ({ id: d.id, title: d.title, dept_code: d.dept_code, deleted_at: d.deleted_at, deleted_by: nm[d.deleted_by] || '', reason: d.delete_reason, record: isRec[d.id], purge_on: isRec[d.id] ? null : addDays(d.deleted_at.slice(0, 10), binDays()) })));
}));
async function binDoc(req, id) {
  need(req);
  const doc = await getDoc(id, { deleted: true });
  if (!doc.deleted_at) fail(404, 'That document isn’t in the recycle bin.');
  const ctx = await makeCtx(req.user);
  if (!can(ctx, doc.dept_id, 'delete')) fail(403, 'You need Delete and restore to restore or remove a deleted document.');
  return doc;
}
app.post('/api/docs/:id/restore', wrap(async (req, res) => {
  const doc = await binDoc(req, req.params.id);
  await db('docs').where({ id: doc.id }).update({ deleted_at: null, deleted_by: null, delete_reason: null });
  await audit(req, doc.dept_id, 'doc.restore', `doc:${doc.id}`, { title: doc.title });
  res.json({ ok: true });
}));
app.post('/api/docs/:id/purge', wrap(async (req, res) => {
  const doc = await binDoc(req, req.params.id);
  if (String(req.body.confirm || '').trim() !== doc.title.trim()) fail(400, 'Type the document’s title exactly to confirm.');
  await H.mayDelete(doc);
  await purgeDoc(doc, req);
  res.json({ ok: true });
}));
// Remove documents that have been in the recycle bin longer than 30 days. Runs every few hours.
async function purgeOld() {
  const cut = new Date(Date.now() - binDays() * 864e5).toISOString();
  const old = await db('docs').whereNotNull('deleted_at').andWhere('deleted_at', '<', cut);
  let n = 0;
  for (const d of old) { try { await H.mayDelete(d); await purgeDoc(d, null); n++; } catch (e) { if (!e.status) console.error('purge:', e.message); } }
  return n;
}
async function purgeDoc(doc, req) {
  const files = await db('files').where({ doc_id: doc.id }).select('stored');
  const versions = (await db('doc_versions').where({ doc_id: doc.id }).count({ n: '*' }))[0].n;
  await db.transaction(async trx => {
    await trx('memos').where({ doc_id: doc.id }).del();
    await trx('assignments').where({ doc_id: doc.id }).del();
    await trx('change_drafts').where({ doc_id: doc.id }).del();
    await trx('suggestions').where({ doc_id: doc.id }).del();
    await trx('follows').where({ doc_id: doc.id }).del();
    await trx('doc_people').where({ doc_id: doc.id }).del();
    await trx('sub_reviews').where({ doc_id: doc.id }).del();
    await trx('notifications').where({ doc_id: doc.id }).update({ doc_id: null, link: null });
    await trx('files').where({ doc_id: doc.id }).del();
    await trx('doc_versions').where({ doc_id: doc.id }).del();
    await trx('docs').where({ id: doc.id }).del();
  });
  for (const f of files) fs.promises.unlink(path.join(UPLOAD_DIR, f.stored)).catch(() => {});
  const detail = { title: doc.title, versions: Number(versions), files: files.length, automatic: req ? undefined : true };
  if (req) await audit(req, doc.dept_id, 'doc.purge', `doc:${doc.id}`, detail);
  else await db('audit').insert({ at: now(), user_id: null, dept_id: doc.dept_id, action: 'doc.purge', target: `doc:${doc.id}`, detail: JSON.stringify(detail) });
}

/* ---------------- review assignments ----------------
   An approver asks someone (any role, even outside the department) to review chosen
   subsections of a draft by a due date. The reviewer reads the draft and its marked changes
   but can't edit, and sends back a report: overall comments, plus a rating and note for each
   subsection. Only approvers and the reviewer see reports. The reviewer can amend theirs
   until the draft is published; then the reviews close and stay with that version. */
const RATINGS = ['none', 'minor', 'careful'];
async function closeAssignments(docId, version, cid) {
  // An expert's regular review (RM-21.6) is of the published text, not this draft: it stays open until they answer.
  await db('assignments').where({ doc_id: docId, change_id: cid || null }).whereIn('status', ['open', 'submitted']).where(q => q.whereNull('expert_id').orWhere('status', 'submitted')).update({ status: 'closed', closed_at: now(), version });
}
// Every paragraph and list item in the draft: id -> { sub, node }.
function blockIndex(draft) {
  const m = new Map();
  const walk = (n, sub) => { m.set(n.id, { sub, node: n }); (n.items || []).forEach(x => walk(x, sub)); };
  draft.secs.forEach(sec => sec.subs.forEach(u => u.blocks.forEach(b => walk(b, u.id))));
  return m;
}
const sid = () => require('crypto').randomBytes(6).toString('hex');
// A report: overall comments, and per subsection a rating, notes, additional notes (wording) and
// suggested changes to single paragraphs or list items. Each suggestion keeps the paragraph's text
// as it was when suggested (base), the new text, and the reason, which is required. Once an
// approver decides a suggestion, the reviewer can't change or remove it.
function cleanReport(r, subs, draft, old) {
  r = r && typeof r === 'object' ? r : {};
  old = old || { notes: {} };
  const idx = blockIndex(draft), notes = {};
  for (const id of subs) {
    const n = (r.notes || {})[id] || {}, prev = ((old.notes || {})[id] || {}).sugg || [];
    const byId = new Map(prev.map(x => [x.id, x]));
    const sugg = [];
    for (const x of (Array.isArray(n.sugg) ? n.sugg : []).slice(0, 60)) {
      const p = byId.get(x && x.id);
      if (p && p.decision) continue; // decided ones are kept below, unchanged
      const b = idx.get(x && x.block);
      if (!b || b.sub !== id) continue;
      const text = str(x.text, 8000), why = str(x.why, 4000);
      if (!text.trim()) continue;
      if (!why.trim()) fail(400, 'Each suggested change needs a reason. Say why the change is needed.');
      sugg.push({ id: p ? p.id : sid(), block: x.block, base: p && p.block === x.block ? p.base : b.node.text, text, why });
    }
    prev.filter(x => x.decision).forEach(x => sugg.push(x));
    if (!n.rating && !n.text && !n.wording && !sugg.length) continue;
    notes[id] = { rating: RATINGS.includes(n.rating) ? n.rating : '', text: str(n.text, 4000), wording: str(n.wording, 8000), sugg };
  }
  return { overall: str(r.overall, 8000), notes };
}
async function assignmentOut(a, acc) {
  const nm = await names([a.reviewer_id, a.assigned_by]);
  const ctx = await makeCtx(await db('users').where({ id: a.reviewer_id }).first());
  return { id: a.id, reviewer_id: a.reviewer_id, reviewer: nm[a.reviewer_id] || '', assigned_by: nm[a.assigned_by] || '', subs: JSON.parse(a.subs), due_on: a.due_on, note: a.note,
    status: a.status, report: a.report ? JSON.parse(a.report) : null, created_at: a.created_at, submitted_at: a.submitted_at, closed_at: a.closed_at, version: a.version,
    outside: !isMember(ctx, a.dept_id), include_sugg: !!a.include_sugg, change_id: a.change_id, expert: !!a.expert_id, on_version: a.on_version || null, no_changes: !!(a.report && JSON.parse(a.report).no_changes) };
}
// People an approver can pick as a reviewer.
app.get('/api/people', wrap(async (req, res) => {
  const u = need(req), ctx = await makeCtx(u);
  const look = s => s && ['people', 'approve', 'reviews'].some(p => s.has(p));
  if (!u.is_admin && !Object.values(ctx.perms).some(look) && !Object.values(ctx.docPerms).some(look)) fail(403, 'Only people who give roles, approve or ask for reviews can look people up.');
  const users = (await db('users').where({ active: true }).select('id', 'name', 'username', 'first_name', 'last_name', 'preferred_name')).sort(NM.byLast).map(x => ({ ...x, shown: NM.shown(x) }));
  const mem = await db('memberships').join('departments', 'departments.id', 'memberships.dept_id').select('memberships.user_id', 'memberships.dept_id', 'memberships.role', 'departments.code');
  res.json(users.map(x => ({ ...x, depts: mem.filter(m => m.user_id === x.id).map(m => ({ id: m.dept_id, code: m.code, role: m.role })) })));
}));
app.get('/api/docs/:id/assignments', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.reviews) fail(403, 'You need Reviews to see review reports.');
  let q = db('assignments').where({ doc_id: doc.id });
  if (!req.query.version) q = q.andWhere({ change_id: cidOf(req) });
  q = req.query.version ? q.andWhere({ version: Number(req.query.version), status: 'closed' }) : q.whereIn('status', ['open', 'submitted']);
  const rows = await q.orderBy('created_at');
  res.json(await Promise.all(rows.map(a => assignmentOut(a, acc))));
}));
app.post('/api/docs/:id/assignments', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.reviews) fail(403, 'You need Reviews to ask for a review.');
  const who = await db('users').where({ id: Number(req.body.reviewer_id), active: true }).first();
  if (!who) fail(400, 'Choose who should review.');
  const t = await target(doc, cidOf(req));
  // In a change draft only its own subsections can be reviewed.
  const ids = new Set(t.kind === 'change' ? t.cd.subs : t.content.secs.flatMap(s => s.subs.map(u => u.id)));
  const subs = [...new Set((Array.isArray(req.body.subs) ? req.body.subs : []).map(String))].filter(id => ids.has(id));
  if (!subs.length) fail(400, 'Choose at least one subsection to review.');
  const due = /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_on || '') ? req.body.due_on : null;
  if (due && due < today()) fail(400, 'The due date has already passed.');
  if (await db('assignments').where({ doc_id: doc.id, reviewer_id: who.id, change_id: t.id }).whereIn('status', ['open', 'submitted']).first())
    fail(409, `${who.name} already has a review of this draft. Change that one instead.`);
  const [id] = await db('assignments').insert({ doc_id: doc.id, dept_id: doc.dept_id, reviewer_id: who.id, assigned_by: req.user.id, subs: JSON.stringify(subs), due_on: due, note: str(req.body.note, 4000), status: 'open', created_at: now(), change_id: t.id,
    include_sugg: !t.id && !!req.body.include_sugg }).returning('id');
  const rid = typeof id === 'object' ? id.id : id;
  const out = await assignmentOut(await db('assignments').where({ id: rid }).first(), acc);
  await audit(req, doc.dept_id, 'review.assign', `doc:${doc.id}`, { reviewer: who.username, subsections: subs.length, due_on: due, outside: out.outside || undefined });
  await N.notify(who.id, { cat: 'reviews', kind: 'review.assigned', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, t.id, 'report'),
    title: `${req.user.name} asked you to review ${subs.length} subsection${subs.length > 1 ? 's' : ''} of “${doc.title}”${t.kind === 'change' ? ` in the change “${t.title}”` : ''}${due ? `, due ${due}` : ''}`, body: out.note || null });
  res.json(out);
}));
// Reviews assigned to me that are still open, for the Documents page.
app.get('/api/assignments/mine', wrap(async (req, res) => {
  const u = need(req);
  const rows = await db('assignments').join('docs', 'docs.id', 'assignments.doc_id').join('departments', 'departments.id', 'assignments.dept_id')
    .where({ 'assignments.reviewer_id': u.id }).whereIn('assignments.status', ['open', 'submitted']).whereNull('docs.deleted_at')
    .select('assignments.id', 'assignments.doc_id', 'assignments.change_id', 'assignments.subs', 'assignments.due_on', 'assignments.status', 'assignments.expert_id', 'docs.title', 'departments.code');
  res.json(rows.map(r => ({ ...r, subs: JSON.parse(r.subs).length })));
}));
app.put('/api/assignments/:aid', wrap(async (req, res) => {
  const u = need(req);
  const a = await db('assignments').where({ id: Number(req.params.aid) }).first();
  if (!a || !['open', 'submitted'].includes(a.status)) fail(404, 'That review is closed or doesn’t exist.');
  const subs = JSON.parse(a.subs);
  if (a.reviewer_id === u.id && req.body.no_changes) {
    // RM-21.6: an expert's "Reviewed: no changes needed" records the review date and closes the review.
    if (!a.expert_id) fail(400, 'Only a subject-matter expert’s regular review can be answered this way.');
    if (a.status !== 'open') fail(409, 'You’ve already sent a report for this review.');
    const doc = await getDoc(a.doc_id);
    await db('assignments').where({ id: a.id }).update({ report: JSON.stringify({ overall: 'Reviewed: no changes needed.', notes: {}, no_changes: true }), status: 'closed', submitted_at: now(), closed_at: now(), version: a.on_version });
    await H.expertDone(req, a, true);
    await N.notify(await N.docMembers(doc, 'reviews'), { cat: 'reviews', kind: 'review.no_changes', actor: u.id, doc_id: a.doc_id, link: docLink(a.doc_id),
      title: `${u.name} reviewed ${subs.length} subsection${subs.length > 1 ? 's' : ''} of “${doc.title}”: no changes needed` });
    return res.json({ ok: true, status: 'closed' });
  }
  if (a.reviewer_id === u.id && req.body.report) {
    // The reviewer saves or sends their report; they can amend it until the draft is published.
    const doc = await getDoc(a.doc_id), t = await target(doc, a.change_id, { open: false });
    const text = a.on_version ? await versionContent(doc.id, a.on_version) : t.content;
    const report = cleanReport(req.body.report, subs, text, a.report ? JSON.parse(a.report) : null), send = !!req.body.submit || a.status === 'submitted';
    await db('assignments').where({ id: a.id }).update({ report: JSON.stringify(report), status: send ? 'submitted' : 'open', submitted_at: send ? (a.submitted_at && !req.body.submit ? a.submitted_at : now()) : null });
    if (req.body.submit) {
      await audit(req, a.dept_id, a.status === 'submitted' ? 'review.amend' : 'review.submit', `doc:${a.doc_id}`);
      if (a.expert_id && a.status !== 'submitted') await H.expertDone(req, a, false);
      const ns = Object.values(report.notes || {}).reduce((t, n) => t + (n.sugg || []).length, 0);
      await N.notify(a.expert_id ? [a.assigned_by, ...(await N.docMembers(doc, 'reviews'))] : a.assigned_by, { cat: ns ? 'suggestions' : 'reviews', kind: a.status === 'submitted' ? 'review.amended' : 'review.sent', actor: u.id, doc_id: a.doc_id, link: docLinkC(a.doc_id, a.change_id, 'reviews'),
        title: `${u.name} ${a.status === 'submitted' ? 'changed their' : 'sent their'} review report on “${doc.title}”${ns ? ` with ${ns} suggested change${ns > 1 ? 's' : ''}` : ''}` });
    }
    return res.json({ ok: true, status: send ? 'submitted' : 'open', report });
  }
  const { acc } = await ctxDoc(req, a.doc_id);
  if (!acc.reviews) fail(403, 'You need Reviews to change a review assignment.');
  const upd = {};
  if ('due_on' in req.body) upd.due_on = /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_on || '') ? req.body.due_on : null;
  if ('note' in req.body) upd.note = str(req.body.note, 4000);
  if (Array.isArray(req.body.subs)) {
    const doc = await getDoc(a.doc_id), tt = await target(doc, a.change_id, { open: false }), ids = new Set(tt.kind === 'change' ? tt.cd.subs : tt.content.secs.flatMap(s => s.subs.map(x => x.id)));
    const ns = [...new Set(req.body.subs.map(String))].filter(id => ids.has(id));
    if (!ns.length) fail(400, 'Choose at least one subsection to review.');
    upd.subs = JSON.stringify(ns);
  }
  if (Object.keys(upd).length) await db('assignments').where({ id: a.id }).update(upd);
  await audit(req, a.dept_id, 'review.change', `doc:${a.doc_id}`, { review: a.id });
  if (Object.keys(upd).length) {
    const d = await getDoc(a.doc_id), what = [upd.due_on !== undefined && upd.due_on !== a.due_on ? (upd.due_on ? `due date is now ${upd.due_on}` : 'no longer has a due date') : '',
      upd.subs && upd.subs !== a.subs ? `now covers ${JSON.parse(upd.subs).length} subsection${JSON.parse(upd.subs).length > 1 ? 's' : ''}` : ''].filter(Boolean);
    if (what.length || (upd.note !== undefined && upd.note !== a.note)) await N.notify(a.reviewer_id, { cat: 'reviews', kind: 'review.changed', actor: req.user.id, doc_id: a.doc_id, link: docLinkC(a.doc_id, a.change_id, 'report'),
      title: `${req.user.name} changed your review of “${d.title}”${what.length ? ': ' + what.join(' and ') : ''}`, body: upd.note || null });
  }
  res.json({ ok: true });
}));
// An approver decides a suggested change: accept (the suggested text replaces the paragraph in
// the draft), modify (their edited version replaces it) or reject (the draft is left alone).
app.post('/api/assignments/:aid/suggestions/:sid', wrap(async (req, res) => {
  const a = await db('assignments').where({ id: Number(req.params.aid) }).first();
  if (!a || !['open', 'submitted'].includes(a.status)) fail(404, 'That review is closed or doesn’t exist.');
  const { doc, acc } = await ctxDoc(req, a.doc_id);
  if (!acc.reviews) fail(403, 'You need Reviews to decide changes suggested in a review.');
  const report = JSON.parse(a.report || '{"notes":{}}');
  let sg = null, subId = null;
  Object.entries(report.notes || {}).forEach(([k, n]) => (n.sugg || []).forEach(x => { if (x.id === req.params.sid) { sg = x; subId = k; } }));
  if (!sg) fail(404, 'Suggestion not found.');
  if (sg.decision) fail(409, `This suggestion was already ${sg.decision.status}.`);
  const action = req.body.action;
  if (!['accept', 'modify', 'reject'].includes(action)) fail(400, 'Choose accept, modify or reject.');
  const decision = { status: action === 'accept' ? 'accepted' : action === 'modify' ? 'modified' : 'rejected', by: req.user.name, at: now() };
  const t = await target(doc, a.change_id);
  let rev = t.rev;
  if (action !== 'reject') {
    if (t.state !== 'editing') fail(423, 'This draft is waiting for approval. Send it back for edits before accepting changes.');
    const draft = t.content, b = blockIndex(draft).get(sg.block);
    if (!b) fail(409, 'That paragraph is no longer in the draft, so the suggestion can’t be applied. Reject it, or make the change by hand.');
    const text = action === 'modify' ? str(req.body.text, 8000) : sg.text;
    if (!text.trim()) fail(400, 'The new wording is empty.');
    b.node.text = text;
    if (action === 'modify') decision.text = text;
    // the reviewer's reason fills the subsection's "Reason" box if it's empty, for the summary of changes
    const u = draft.secs.flatMap(x => x.subs).find(x => x.id === b.sub);
    if (u && !(u.note || '').trim()) u.note = sg.why;
    rev = t.rev + 1;
    await t.set({ content: checkContent(draft), rev, updated_by: req.user.id, updated_at: now() });
  } else if (req.body.reason) decision.reason = str(req.body.reason, 2000);
  sg.decision = decision;
  await db('assignments').where({ id: a.id }).update({ report: JSON.stringify(report) });
  await audit(req, a.dept_id, `suggestion.${decision.status}`, `doc:${a.doc_id}`, { review: a.id, block: sg.block });
  await N.notify(a.reviewer_id, { cat: 'suggestions', kind: `suggestion.${decision.status}`, actor: req.user.id, doc_id: a.doc_id, link: docLinkC(a.doc_id, a.change_id, 'report'),
    title: `${req.user.name} ${decision.status === 'modified' ? 'accepted with changes' : decision.status} a change you suggested in “${doc.title}”`, body: decision.reason ? `Reason: ${decision.reason}` : null });
  res.json({ ok: true, decision, rev });
}));

app.delete('/api/assignments/:aid', wrap(async (req, res) => {
  const a = await db('assignments').where({ id: Number(req.params.aid) }).first();
  if (!a || !['open', 'submitted'].includes(a.status)) fail(404, 'That review is closed or doesn’t exist.');
  const { acc } = await ctxDoc(req, a.doc_id);
  if (!acc.reviews) fail(403, 'You need Reviews to withdraw a review.');
  await db('assignments').where({ id: a.id }).update({ status: 'withdrawn', closed_at: now() });
  await audit(req, a.dept_id, 'review.withdraw', `doc:${a.doc_id}`, { review: a.id });
  const wd = await getDoc(a.doc_id);
  await N.notify(a.reviewer_id, { cat: 'reviews', kind: 'review.withdrawn', actor: req.user.id, doc_id: a.doc_id, link: '#home', title: `${req.user.name} withdrew your review of “${wd.title}”. Nothing more is needed from you` });
  res.json({ ok: true });
}));

app.post('/api/docs/:id/submit', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access.');
  const t = await target(doc, cid);
  if (t.state !== 'editing') fail(409, 'This draft is already waiting for approval.');
  await sentBlock(doc, t.kind === 'full' ? 'Send the full draft' : 'Send this change draft', t.kind === 'full' ? null : t.id);
  const note = str(req.body.note, 2000);
  await t.set({ state: 'submitted', submitted_by: req.user.id, submitted_at: now(), state_note: note || null, approvals: [] });
  await audit(req, doc.dept_id, 'doc.submit', `doc:${doc.id}`, { note, change: t.id || undefined });
  const chain = chainOf(doc);
  if (chain) { t.approvals = []; await chainTurn(req, doc, t, chainState(chain, [], sigOf(t)), note); return res.json({ ok: true }); }
  await N.notify(await N.docMembers(doc, 'approve'), { cat: 'drafts', kind: 'draft.submitted', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, t.id),
    title: t.kind === 'change' ? `${req.user.name} sent the change “${t.title}” to “${doc.title}” for approval` : `${req.user.name} sent “${doc.title}” for approval`, body: note || null });
  res.json({ ok: true });
}));

app.post('/api/docs/:id/return', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can send a draft back.');
  const t = await target(doc, cid);
  if (t.kind === 'change' && t.cd.from_full) return sectionBack(req, res, doc, t, 'return');
  const note = str(req.body.note, 2000);
  await t.set({ state: 'editing', state_note: note ? `Sent back: ${note}` : 'Sent back for more edits.', approvals: [] });
  await audit(req, doc.dept_id, 'doc.return', `doc:${doc.id}`, { note, change: t.id || undefined });
  await N.notify([t.submitted_by, ...(await N.docMembers(doc, 'edit', 'approve'))], { cat: 'drafts', kind: 'draft.returned', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, t.id),
    title: t.kind === 'change' ? `${req.user.name} sent the change “${t.title}” to “${doc.title}” back for more edits` : `${req.user.name} sent “${doc.title}” back for more edits`, body: note || null });
  res.json({ ok: true });
}));

/* ----- approval chains (RM-21.3) -----
   A document can require more than one approver, in order or in any order (docs.chain). Each approval
   is kept with the draft or change draft it was given on, with a fingerprint of the text: an approval
   only counts while the text is the same. Sending back clears them. Publishing needs them all, and
   the version keeps them. */
const sigOf = t => crypto.createHash('sha1').update(JSON.stringify(t.content)).digest('hex');
const chainOf = doc => { const c = D.J(doc.chain, null); return c && c.steps && c.steps.length ? c : null; };
async function chainView(doc, t, ctx, acc) {
  const chain = chainOf(doc);
  if (!chain) return null;
  const st = chainState(chain, t.approvals, sigOf(t)), nm = await names(chain.steps);
  const actor = t.state === 'submitted' && acc.approve ? chainActor(ctx, acc, st, null) : { error: t.state === 'submitted' ? 'Only approvers can approve.' : 'Approvals start once it’s sent for approval.' };
  return { mode: st.mode, done: st.done, next: st.next, steps: st.steps.map(x => ({ step: x.step, user_id: x.user_id, name: nm[x.user_id] || '', approval: x.approval ? { name: x.approval.name, for_name: x.approval.for_name, at: x.approval.at, note: x.approval.note } : null })),
    can_approve: !actor.error, acting_for: actor.for ? actor.for.name : null, why_not: actor.error || null };
}
// Delegates standing in for these approvers on this document today (RM-21.9).
async function delegatesFor(ids, doc) {
  const { running, covers } = require('./access');
  const ds = ids.length ? (await db('delegations').whereIn('approver_id', ids).whereNull('ended_at')).filter(d => running(d) && covers(d, doc)) : [];
  const out = [];
  for (const d of ds) { const u = await db('users').where({ id: d.delegate_id, active: true }).first(); if (u && isMember(await makeCtx(u, { noDelegation: true }), doc.dept_id)) out.push(u.id); }
  return out;
}
const appName = a => (a.for_name ? `${a.name} for ${a.for_name} (delegated)` : a.name);
// RM-21.9: how an action by a delegate is recorded: "Pat Lee for Sam Ortiz", with both ids in the log.
const actName = (req, act) => (act && act.for ? `${req.user.name} for ${act.for.name}` : req.user.name);
const forOf = act => (act && act.for ? { for: act.for.name, for_id: act.for.id, delegated: true } : {});
const forId = req => (req.act && req.act.for ? req.act.for.id : null);
const pubBy = (r, nm) => { const g = id => (typeof nm === 'function' ? nm(id, r.published_at) : nm[id] || ''); return r.published_for ? `${g(r.published_by)} for ${g(r.published_for)} (delegated)` : g(r.published_by); };
async function chainTurn(req, doc, t, st, note) {
  const who = st.mode === 'order' ? (st.next !== null ? [st.steps[st.next].user_id] : []) : st.steps.filter(x => !x.approval).map(x => x.user_id);
  const what = t.kind === 'change' ? `the change “${t.title}” to “${doc.title}”` : `“${doc.title}”`;
  await N.notify([...who, ...(await delegatesFor(who, doc))], { cat: 'drafts', kind: 'chain.turn', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, t.id),
    title: st.mode === 'order' && st.steps.some(x => x.approval) ? `It’s your turn to approve ${what}` : `${what.charAt(0).toUpperCase() + what.slice(1)} is waiting for your approval`, body: note || null });
}
app.post('/api/docs/:id/approve', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, ctx, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can approve.');
  const chain = chainOf(doc);
  if (!chain) fail(409, 'This document has no approval chain. Publish it as usual.');
  const t = await target(doc, cid);
  if (t.state !== 'submitted') fail(409, 'Approvals are given once it’s sent for approval.');
  const sig = sigOf(t), st = chainState(chain, t.approvals, sig);
  const a = chainActor(ctx, acc, st, req.body.for);
  if (a.error) fail(409, a.error);
  const ap = { step: a.step, user_id: req.user.id, name: req.user.name, for_id: a.for ? a.for.id : null, for_name: a.for ? a.for.name : null, at: now(), sig, note: str(req.body.note, 1000) || null };
  const list = t.approvals.filter(x => x.sig === sig && x.step !== a.step).concat([ap]);
  await t.set({ approvals: list });
  await audit(req, doc.dept_id, 'chain.approve', `doc:${doc.id}`, { step: a.step + 1, of: chain.steps.length, ...forOf(a), change: t.id || undefined });
  const st2 = chainState(chain, list, sig);
  if (st2.done) {
    const who = [...chain.steps, t.submitted_by, ...(await delegatesFor(chain.steps, doc))];
    await N.notify(who, { cat: 'drafts', kind: 'chain.done', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, t.id),
      title: `All ${chain.steps.length} approvals are in for ${t.kind === 'change' ? `the change “${t.title}” to ` : ''}“${doc.title}”: it’s ready to publish` });
  } else if (st2.mode === 'order') await chainTurn(req, doc, t, st2, ap.note);
  res.json({ ok: true, done: st2.done, step: a.step, for: a.for ? a.for.name : null });
}));
// Publishing needs every approval in the chain. Returns what the version keeps.
async function chainGate(doc, t) {
  const chain = chainOf(doc);
  if (!chain) return null;
  const st = chainState(chain, t.approvals, sigOf(t));
  if (!st.done) {
    const nm = await names(st.steps.filter(x => !x.approval).map(x => x.user_id));
    fail(409, `Still waiting for approval from ${st.steps.filter(x => !x.approval).map(x => nm[x.user_id] || 'someone').join(', ')}. Everyone in the approval chain must approve${chain.mode === 'order' ? ', in order,' : ''} before it can be published.`);
  }
  return st.steps.map(x => ({ step: x.step, user_id: x.approval.user_id, name: x.approval.name, for_id: x.approval.for_id, for_name: x.approval.for_name, at: x.approval.at, note: x.approval.note }));
}

// Section-by-section sign-off while a draft is reviewed. A sign-off stays valid only while the
// subsection is unchanged: any later edit to it needs a fresh sign-off.
app.post('/api/docs/:id/review', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can sign off sections.');
  const act = actingFor(acc, req.body.for);
  if (act.error) fail(403, act.error);
  const subId = str(req.body.sub_id, 40);
  const t = await target(doc, cidOf(req));
  const { list } = await reviewState(doc, t.content, t.reviews);
  const c = list.find(x => x.id === subId);
  if (!c) fail(404, 'That subsection has no changes to sign off.');
  const rv = t.reviews;
  if (req.body.approve === false) delete rv[subId];
  else rv[subId] = { sig: c.sig, by: req.user.id, name: actName(req, act), for_id: act.for ? act.for.id : null, at: now() };
  await t.set({ reviews: rv });
  await audit(req, doc.dept_id, req.body.approve === false ? 'review.undo' : 'review.approve', `doc:${doc.id}`, { sub: subId, title: c.title, kind: c.kind, ...forOf(act) });
  res.json({ ok: true });
}));

// Publishing issues the whole draft as one new version, once every changed subsection is signed off.
// Each changed subsection gets the name of whoever signed it off and the effective date.
// One approver name and date for every subsection that has none (scanned signatures don't
// come through an import), so nobody has to type it 100+ times.
function fillBlanks(draft, body) {
  const fillBy = str(body.fill_by, 120), fillOn = /^\d{4}-\d{2}-\d{2}$/.test(body.fill_on || '') ? body.fill_on : '';
  let filled = 0;
  draft.secs.forEach(s => s.subs.forEach(u => {
    let f = 0;
    if (fillBy && !(u.by || '').trim()) { u.by = fillBy; f = 1; }
    if (fillOn && !u.date) { u.date = fillOn; f = 1; }
    filled += f;
  }));
  return { filled, fillBy, fillOn };
}
// Version 1 came from an import and nothing newer has been published yet.
async function baselineFixable(doc) {
  if (doc.latest_version !== 1) return false;
  return !!(await db('audit').where({ action: 'doc.baseline', target: `doc:${doc.id}` }).first());
}

app.post('/api/docs/:id/publish', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can publish.');
  // RM-21.9: a delegate publishes in their approver's name too; both names are recorded.
  const act = actingFor(acc, req.body.for);
  if (act.error) fail(403, act.error);
  req.act = act;
  // RM-26: check the acknowledgment choice before anything is published
  const ak = req.body.ack;
  if (ak && ak.require && !ak.all && !(ak.roles || []).length && !(ak.groups || []).length) fail(400, 'Choose who has to acknowledge: the whole department, or at least one role or group.');
  // RM-05.3: in a union shop, the meet and confer answer, checked before anything is published
  if (!req.body.baseline && !req.body.correct_baseline) req.labor = await H.laborCheck(req, doc);
  const cid = cidOf(req);
  if (cid) return publishChange(req, res, doc, cid);
  const draft = JSON.parse(doc.draft);
  if (!req.body.baseline && !req.body.correct_baseline) await sentBlock(doc, 'Publish the full draft');
  const { list } = await reviewState(doc, draft);
  if (D.J(doc.conflicts, []).length) fail(409, 'Some subsections were also changed by a change draft that was published. Choose which text to keep in each before publishing.');
  // Reviews still waiting for a report don't block publishing, but the approver confirms first.
  const waiting = await db('assignments').where({ doc_id: doc.id, status: 'open', change_id: null }).whereNull('expert_id').select('reviewer_id', 'due_on');
  if (waiting.length && !req.body.ignore_open_reviews) {
    const nm = await names(waiting.map(w => w.reviewer_id));
    return res.status(409).json({ error: `${waiting.length} review${waiting.length > 1 ? 's haven’t' : ' hasn’t'} been sent back yet.`, open_reviews: waiting.map(w => ({ name: nm[w.reviewer_id] || '', due_on: w.due_on })) });
  }
  // Correcting an imported baseline (a missed page, an OCR fragment) before anything newer
  // is published: version 1 is replaced in place and keeps its original approval dates.
  if (req.body.correct_baseline) {
    if (!(await baselineFixable(doc))) fail(409, 'Only an imported version 1 can be corrected, and only until version 2 is published.');
    const reason = str(req.body.note, 2000);
    if (reason.length < 3) fail(400, 'Say briefly what was corrected. It goes in the version history.');
    const { filled } = fillBlanks(draft, req.body);
    const old = await db('doc_versions').where({ doc_id: doc.id, version: 1 }).first();
    const note = `${old.note || ''}\nCorrected ${today()} by ${req.user.name}: ${reason}`.trim();
    const next = JSON.parse(JSON.stringify(draft));
    next.secs.forEach(s => s.subs.forEach(u => { delete u.note; delete u.rw; }));
    await db.transaction(async trx => {
      await trx('doc_versions').where({ id: old.id }).update({ content: JSON.stringify(draft), note, effective_on: baselineDate(draft) });
      await trx('docs').where({ id: doc.id }).update({ draft: JSON.stringify(next), draft_rev: doc.draft_rev + 1, draft_state: 'editing', state_note: null, submitted_by: null, submitted_at: null, reviews: null });
    });
    await audit(req, doc.dept_id, 'doc.baseline.correct', `doc:${doc.id}`, { reason, subsections: list.length, filled });
    await closeAssignments(doc.id, 1);
    return res.json({ version: 1, corrected: true, changed: list.length, filled });
  }
  // An existing, already-approved SOP brought into PACT becomes version 1 as it stands:
  // its subsections keep their original approval names and dates.
  const baseline = !!req.body.baseline;
  if (baseline && doc.latest_version) fail(409, 'Only a document that has never been published can be issued as the approved baseline.');
  if (baseline) {
    const version = 1, note = str(req.body.note, 2000) || 'Existing approved document brought into PACT as the baseline.';
    // Optional: one approver name and date for every subsection that has none (scanned
    // signatures don't come through the import), so nobody has to type it 100+ times.
    const { filled, fillBy, fillOn } = fillBlanks(draft, req.body);
    const next = JSON.parse(JSON.stringify(draft));
    next.secs.forEach(s => s.subs.forEach(u => { delete u.note; delete u.rw; }));
    const pubContent = JSON.stringify(await H.withGlossary(doc, draft));
  await db.transaction(async trx => {
      await trx('doc_versions').insert({ doc_id: doc.id, version, content: pubContent, note, submitted_by: doc.submitted_by, published_by: req.user.id, published_at: now(), effective_on: baselineDate(draft),
        edition: 1, change_no: 0, changed: list.length, title: 'Brought into PACT' });
      await trx('docs').where({ id: doc.id }).update({ draft: JSON.stringify(next), draft_rev: doc.draft_rev + 1, draft_state: 'editing', state_note: null, published_version: version, submitted_by: null, submitted_at: null, reviews: null });
    });
    await audit(req, doc.dept_id, 'doc.baseline', `doc:${doc.id}`, { subsections: list.length, note, filled, fill_by: fillBy || undefined, fill_on: fillOn || undefined });
    await closeAssignments(doc.id, version);
    const ack = await H.ackAfterPublish(req, doc, version);
    return res.json({ version, changed: list.length, baseline: true, filled, ack });
  }
  // RM-19: no empty publishes. Until header changes live outside the draft (RM-14), a change to the
  // header template, section titles or works cited still counts as something to publish.
  if (doc.latest_version && !list.length) {
    const prior = await versionContent(doc.id, doc.latest_version);
    const bare = c => JSON.stringify({ start: Number((c.meta || {}).start) || 1, refs: c.refs || [], secs: (c.secs || []).map(x => ({ ...x, subs: (x.subs || []).map(u => { const y = { ...u }; delete y.by; delete y.date; delete y.note; delete y.rw; return y; }) })) });
    if (bare(prior) === bare(draft)) fail(409, 'Nothing to publish: the draft is the same as the current version. To record a review with no changes, use Mark as fully reviewed in History.');
  }
  const approvals = await chainGate(doc, await target(doc, null));
  const open = list.filter(c => !c.approved);
  if (open.length && !req.body.approve_rest) return res.status(409).json({ error: `${open.length} changed subsection${open.length > 1 ? 's still need' : ' still needs'} sign-off.`, open: open.map(c => c.id) });
  let eff = req.body.effective_on || null;
  if (eff && (!isDate(eff) || eff < today())) fail(400, 'The effective date can’t be in the past.');
  if (eff === today()) eff = null;
  const rv = reviewsOf(doc);
  const date = eff || today();
  const byId = Object.fromEntries(list.map(c => [c.id, c]));
  draft.secs.forEach(s => s.subs.forEach(u => {
    const c = byId[u.id];
    if (c && c.kind !== 'removed') { u.by = c.approved ? rv[u.id].name : actName(req, req.act); u.date = date; }
  }));
  const version = (doc.latest_version || 0) + 1;
  const note = str(req.body.note, 2000), vtitle = str(req.body.title, 200);
  // RM-11.2: "This was a full review" starts a new edition; anything else is the next change in it.
  const fullReview = !!req.body.full_review || !doc.latest_version;
  const num = await nextNumbers(doc, fullReview);
  const prior = doc.latest_version ? await versionContent(doc.id, doc.latest_version) : null;
  const next = JSON.parse(JSON.stringify(draft));
  next.secs.forEach(s => s.subs.forEach(u => { delete u.note; delete u.rw; })); // reasons belong to the version just issued
  const pubContent = JSON.stringify(await H.withGlossary(doc, draft));
  await db.transaction(async trx => {
    await trx('doc_versions').insert({ doc_id: doc.id, version, content: pubContent, note: note || null, submitted_by: doc.submitted_by, published_by: req.user.id, published_at: now(), effective_on: eff,
      ...num, full_review: fullReview, changed: list.length, title: vtitle || null, approvals: approvals ? JSON.stringify(approvals) : null, published_for: forId(req) });
    await trx('docs').where({ id: doc.id }).update({ draft: JSON.stringify(next), draft_rev: doc.draft_rev + 1, draft_state: 'editing', state_note: null, published_version: version, submitted_by: null, submitted_at: null, reviews: null, approvals: null });
  });
  if (prior) await stepChangeDrafts(doc, prior, draft, version);
  const inputBy = (await db('assignments').where({ doc_id: doc.id, change_id: null }).whereIn('status', ['submitted']).select('reviewer_id')).map(r => r.reviewer_id);
  await closeAssignments(doc.id, version);
  await audit(req, doc.dept_id, 'doc.publish', `doc:${doc.id}`, { version, ...num, full_review: fullReview || undefined, changed: list.length, effective_on: eff, note, ...forOf(req.act) });
  const fresh = await getDoc(doc.id);
  await N.notify([...(await N.followersOf(fresh)), ...inputBy, doc.submitted_by], { cat: 'following', kind: 'doc.published', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id),
    title: `${enumLabel(num.edition, num.change_no)} of “${doc.title}” was published${eff ? `; it takes effect ${eff}` : ''}`, body: note || null });
  const ack = await H.ackAfterPublish(req, doc, version);
  await H.laborRecord(req, doc, { version }, req.labor);
  res.json({ version, ...num, changed: list.length, effective_on: eff, ack });
}));

// RM-10.3, from the full draft's side: a newly published full version changed subsections that an
// open change draft also covers. Where the change draft hadn't touched one, it takes the new text;
// where it had, its editor picks (a conflict), as with the full draft.
async function stepChangeDrafts(doc, prior, next, version) {
  const open = await db('change_drafts').where({ doc_id: doc.id }).whereIn('state', ['editing', 'submitted']);
  for (const row of open) {
    const cd = D.parse(row);
    let touched = false;
    for (const id of [...cd.subs]) {
      if (cd.base_sigs[id] === 'new') continue;
      const was = D.findSub(prior, id), now2 = D.findSub(next, id), mine = cd.overlay.subs[id];
      if (!was) continue;
      if (now2 && D.same(now2.u, was.u)) continue; // the full version left it alone
      if (D.same(mine, was.u)) { // the change draft hadn't edited it: follow the new version
        if (now2) { cd.overlay.subs[id] = D.stamped(now2.u); cd.base_sigs[id] = require('./changes').sig(now2.u); }
        else { cd.subs = cd.subs.filter(x => x !== id); delete cd.overlay.subs[id]; }
      } else {
        cd.conflicts = cd.conflicts.filter(c => c.sub !== id);
        cd.conflicts.push({ sub: id, kind: now2 ? 'both' : 'removed', version, title: (now2 || was).u.title, theirs: now2 ? D.stamped(now2.u) : null, at: now() });
      }
      touched = true;
    }
    if (touched) await db('change_drafts').where({ id: cd.id }).update(mapChange({ overlay: cd.overlay, subs: cd.subs, base_sigs: cd.base_sigs, conflicts: cd.conflicts, rev: cd.rev + 1 }, cd, prior));
  }
}

// Publishing a change draft (RM-10.2): a new version of the document that changes only its subsections.
async function publishChange(req, res, doc, cid) {
  const t = await target(doc, cid);
  await sentBlock(doc, 'Publish this change draft', t.id);
  if (t.conflicts.length) fail(409, 'Some subsections in this change draft were also changed in a newer version. Choose which text to keep in each before publishing.');
  const waiting = await db('assignments').where({ doc_id: doc.id, status: 'open', change_id: t.id }).select('reviewer_id', 'due_on');
  if (waiting.length && !req.body.ignore_open_reviews) {
    const nm = await names(waiting.map(w => w.reviewer_id));
    return res.status(409).json({ error: `${waiting.length} review${waiting.length > 1 ? 's haven’t' : ' hasn’t'} been sent back yet.`, open_reviews: waiting.map(w => ({ name: nm[w.reviewer_id] || '', due_on: w.due_on })) });
  }
  const content = t.content, prior = t.base;
  const { list } = await reviewState(doc, content, t.reviews);
  if (!list.length) fail(400, 'Nothing in this change draft differs from the current version yet.');
  const approvals = await chainGate(doc, t);
  const open = list.filter(c => !c.approved);
  if (open.length && !req.body.approve_rest) return res.status(409).json({ error: `${open.length} changed subsection${open.length > 1 ? 's still need' : ' still needs'} sign-off.`, open: open.map(c => c.id) });
  let eff = req.body.effective_on || null;
  if (eff && (!isDate(eff) || eff < today())) fail(400, 'The effective date can’t be in the past.');
  if (eff === today()) eff = null;
  const date = eff || today(), byId = Object.fromEntries(list.map(c => [c.id, c]));
  content.secs.forEach(s => s.subs.forEach(u => { const c = byId[u.id]; if (c && c.kind !== 'removed') { u.by = c.approved ? t.reviews[u.id].name : actName(req, req.act); u.date = date; } }));
  const version = doc.latest_version + 1, num = await nextNumbers(doc, false), note = str(req.body.note, 2000);
  // Keep the full draft in step (RM-10.3): it takes each new text unless it changed that subsection too.
  const draft = JSON.parse(doc.draft), conflicts = D.J(doc.conflicts, []);
  for (const id of t.cd.subs) {
    const nu = D.findSub(content, id), old = D.findSub(prior, id), mine = D.findSub(draft, id);
    if (!nu || !byId[id]) continue; // unchanged in this change draft
    if (!old) { if (!mine) D.place(draft, D.stamped(nu.u), D.placeOf(content, id)); else if (D.same(mine.u, nu.u)) mine.sec.subs[mine.idx] = D.stamped(nu.u); continue; }
    if (mine && (D.same(mine.u, old.u) || D.same(mine.u, nu.u))) { mine.sec.subs[mine.idx] = D.stamped(nu.u); continue; }
    const k = conflicts.findIndex(c => c.sub === id); if (k >= 0) conflicts.splice(k, 1);
    conflicts.push({ sub: id, kind: mine ? 'both' : 'removed', version, change: t.title, title: nu.u.title, theirs: D.stamped(nu.u), place: D.placeOf(content, id), at: now() });
  }
  const keys = new Set((draft.refs || []).map(r => r.key));
  (content.refs || []).forEach(r => { if (!keys.has(r.key)) { (draft.refs = draft.refs || []).push(r); keys.add(r.key); } });
  // The memo this change makes permanent (RM-10.5) is rescinded, once the approver confirms.
  let memo = null;
  if (t.cd.memo_id && req.body.rescind_memo) memo = await db('memos').where({ id: t.cd.memo_id, doc_id: doc.id }).first();
  const pubContent = JSON.stringify(await H.withGlossary(doc, content));
  await db.transaction(async trx => {
    await trx('doc_versions').insert({ doc_id: doc.id, version, content: pubContent, note: note || null, submitted_by: t.submitted_by, published_by: req.user.id, published_at: now(), effective_on: eff,
      ...num, full_review: false, changed: list.length, title: t.title, change_id: t.id, approvals: approvals ? JSON.stringify(approvals) : null, published_for: forId(req) });
    await trx('docs').where({ id: doc.id }).update({ draft: JSON.stringify(draft), draft_rev: doc.draft_rev + 1, conflicts: conflicts.length ? JSON.stringify(conflicts) : null, published_version: version });
    await trx('change_drafts').where({ id: t.id }).update({ state: 'published', published_version: version, closed_at: now(), overlay: JSON.stringify({ subs: Object.fromEntries(t.cd.subs.map(id => [id, (D.findSub(content, id) || {}).u]).filter(x => x[1])), refs: t.cd.overlay.refs || [] }) });
    if (memo) {
      const m = JSON.parse(memo.data); m.state = 'rescinded'; m.closed = today(); (m.log = m.log || []).push({ d: today(), a: `Rescinded: made permanent in ${enumLabel(num.edition, num.change_no)}`, by: req.user.name });
      await trx('memos').where({ id: memo.id }).update({ data: JSON.stringify(m), updated_by: req.user.id, updated_at: now() });
    }
  });
  const inputBy = (await db('assignments').where({ doc_id: doc.id, change_id: t.id }).whereIn('status', ['submitted']).select('reviewer_id')).map(r => r.reviewer_id);
  await closeAssignments(doc.id, version, t.id);
  await audit(req, doc.dept_id, 'doc.publish', `doc:${doc.id}`, { ...forOf(req.act), version, ...num, change: t.id, title: t.title, changed: list.length, effective_on: eff, note, conflicts: conflicts.length || undefined, memo_rescinded: memo ? memo.id : undefined });
  const fresh = await getDoc(doc.id);
  await N.notify([...(await N.followersOf(fresh)), ...inputBy, t.submitted_by], { cat: 'following', kind: 'doc.published', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id),
    title: `${enumLabel(num.edition, num.change_no)} of “${doc.title}” (${t.title}) was published${eff ? `; it takes effect ${eff}` : ''}`, body: note || null });
  if (conflicts.length) await N.notify(await N.docMembers(doc, 'edit'), { cat: 'drafts', kind: 'draft.conflict', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id),
    title: `The change “${t.title}” was published, and the full draft of “${doc.title}” had also changed ${conflicts.length === 1 ? 'one of its subsections' : 'some of its subsections'}: choose which text to keep` });
  const ack = await H.ackAfterPublish(req, doc, version);
  await H.laborRecord(req, doc, { version }, req.labor);
  res.json({ version, ...num, changed: list.length, effective_on: eff, conflicts: conflicts.length, memo_rescinded: !!memo, ack });
}

/* ---------------- suggested changes from readers (RM-09) ----------------
   Anyone who can read the published text can suggest new wording for a paragraph or list item,
   with a reason. Editors and up see open suggestions beside the text in the full draft and accept,
   modify, mark as done or decline each one; the person who suggested it is told. Approvers can
   include them in a review, so a reviewer recommends what to do before the approver decides. */
const SG_STATUS = { accepted: 'accepted', modified: 'accepted with changes', done: 'handled in the draft', declined: 'declined', withdrawn: 'withdrawn' };
const SG_RECS = ['approve', 'amend', 'reject', 'discuss'];
async function sgOut(rows, content) {
  const L = changes.labels(content || { secs: [] });
  const NA = await nameHist(rows.flatMap(r => [r.user_id, r.decided_by]));
  return rows.map(r => ({ id: r.id, sub: r.sub, block: r.block, label: (L.get(r.block) || {}).label || null, version: r.version, original: r.original, text: r.text, why: r.why,
    status: r.status, by: NA(r.user_id, r.created_at), user_id: r.user_id, created_at: r.created_at, decided_by: r.decided_by ? NA(r.decided_by, r.decided_at) : null, decided_at: r.decided_at,
    decision_reason: r.decision_reason, decision_text: r.decision_text, recs: D.J(r.recs, []) }));
}
// What the person opening the document should see: open suggestions for editors (on the full draft),
// those in their review for a reviewer asked to sort them, and their own for everyone.
async function suggestionsFor(req, doc, acc, view) {
  const content = view === 'draft' ? JSON.parse(doc.draft) : null;
  if (view === 'draft' && (acc.edit || acc.suggestions)) return sgOut(await db('suggestions').where({ doc_id: doc.id, status: 'open' }).orderBy('id'), content);
  if (view === 'draft' && acc.assignment && acc.assignment.include_sugg) {
    const rows = await db('suggestions').where({ doc_id: doc.id, status: 'open' }).whereIn('sub', acc.assignment.subs).orderBy('id');
    return sgOut(rows, content);
  }
  const mine = await db('suggestions').where({ doc_id: doc.id, user_id: req.user.id }).orderBy('id', 'desc').limit(100);
  return sgOut(mine, content || (doc.published_version ? await versionContent(doc.id, doc.published_version) : null));
}
async function sgRow(req, sid) {
  need(req);
  const r = await db('suggestions').where({ id: Number(sid) }).first();
  if (!r) fail(404, 'Suggestion not found.');
  return r;
}
app.post('/api/docs/:id/suggestions', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!doc.published_version || !acc.readPublished) fail(403, 'You can suggest changes to a published document you can read.');
  if (!acc.suggest) fail(403, `Suggest a change is for ${(await db('departments').where({ id: doc.dept_id }).first()).code} and the people who work on this document. To raise something, contact the department.`);
  let content = await versionContent(doc.id, doc.published_version);
  content = visibleTo(acc, content).content;
  const L = changes.labels(content), block = str(req.body.block, 40), hit = L.get(block);
  if (!hit || hit.sub === block) fail(400, 'Pick the paragraph or list item to change.');
  const why = str(req.body.why, 2000), text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 8000) : '';
  if (why.length < 3) fail(400, 'Say why it should change. The editors need the reason to decide.');
  if (text && text === hit.text) fail(400, 'The suggested wording is the same as the current text.');
  const open = Number((await db('suggestions').where({ doc_id: doc.id, user_id: req.user.id, status: 'open' }).count({ n: '*' }))[0].n);
  if (open >= 50) fail(429, 'You have 50 suggestions waiting on this document. Wait for some to be decided first.');
  const [id] = (await db('suggestions').insert({ doc_id: doc.id, user_id: req.user.id, sub: hit.sub, block, version: doc.published_version, original: hit.text, text: text || null, why, status: 'open', created_at: now() }).returning('id')).map(r => r.id ?? r);
  await audit(req, doc.dept_id, 'suggestion.create', `doc:${doc.id}`, { suggestion: id, block: hit.label });
  await N.notify(await N.docMembers(doc, 'suggestions'), { cat: 'suggestions', kind: 'suggestion.new', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id, 'suggestions'),
    title: `${req.user.name} suggested a change to ${hit.label} in “${doc.title}”`, body: `Reason: ${why}` });
  res.json({ id });
}));
app.delete('/api/suggestions/:sid', wrap(async (req, res) => {
  const r = await sgRow(req, req.params.sid);
  if (r.user_id !== req.user.id) fail(403, 'Only the person who suggested it can withdraw it.');
  if (r.status !== 'open') fail(409, 'This suggestion was already decided.');
  await db('suggestions').where({ id: r.id }).update({ status: 'withdrawn', decided_at: now() });
  res.json({ ok: true });
}));
// A reviewer asked to sort viewers' suggestions recommends what to do (RM-09.1).
app.post('/api/suggestions/:sid/recommend', wrap(async (req, res) => {
  const r = await sgRow(req, req.params.sid);
  if (r.status !== 'open') fail(409, 'This suggestion was already decided.');
  const a = await db('assignments').where({ doc_id: r.doc_id, reviewer_id: req.user.id, change_id: null, include_sugg: true }).whereIn('status', ['open', 'submitted']).first();
  if (!a || !JSON.parse(a.subs).includes(r.sub)) fail(403, 'You weren’t asked to sort suggestions on this part.');
  const rec = SG_RECS.includes(req.body.rec) ? req.body.rec : null;
  const recs = D.J(r.recs, []).filter(x => x.user_id !== req.user.id);
  if (rec) recs.push({ user_id: req.user.id, name: req.user.name, rec, note: str(req.body.note, 2000), text: rec === 'amend' ? str(req.body.text, 8000) : '', at: now() });
  await db('suggestions').where({ id: r.id }).update({ recs: recs.length ? JSON.stringify(recs) : null });
  res.json({ ok: true, recs });
}));
app.post('/api/suggestions/:sid/decide', wrap(async (req, res) => {
  const r = await sgRow(req, req.params.sid);
  const { doc, acc } = await ctxDoc(req, r.doc_id);
  if (!acc.suggestions) fail(403, 'You need Suggestions to decide suggested changes.');
  if (r.status !== 'open') fail(409, `This suggestion was already ${SG_STATUS[r.status] || r.status}.`);
  const action = req.body.action;
  if (!['accept', 'modify', 'done', 'decline'].includes(action)) fail(400, 'Choose accept, modify, done or decline.');
  if (action === 'accept' && !r.text) fail(400, 'This suggestion has no wording to apply. Make the change by hand and mark it as done, or decline it.');
  const up = { status: action === 'accept' ? 'accepted' : action === 'modify' ? 'modified' : action === 'decline' ? 'declined' : 'done', decided_by: req.user.id, decided_at: now(), decision_reason: str(req.body.reason, 2000) || null };
  let label = null;
  if (action === 'accept' || action === 'modify') {
    if (doc.draft_state !== 'editing') fail(423, 'The draft is waiting for approval. Send it back for edits before applying a suggestion.');
    const draft = JSON.parse(doc.draft), b = blockIndex(draft).get(r.block);
    if (!b) fail(409, 'That paragraph is no longer in the draft, so the suggestion can’t be applied. Make the change by hand and mark it as done, or decline it.');
    const text = action === 'modify' ? (typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 8000) : '') : r.text;
    if (!text) fail(400, 'The new wording is empty.');
    b.node.text = text;
    if (action === 'modify') up.decision_text = text;
    const u = draft.secs.flatMap(x => x.subs).find(x => x.id === b.sub);
    if (u && !(u.note || '').trim()) u.note = r.why.slice(0, 300);
    await db('docs').where({ id: doc.id }).update({ draft: JSON.stringify(checkContent(draft)), draft_rev: doc.draft_rev + 1, updated_by: req.user.id, updated_at: now() });
    label = (changes.labels(draft).get(r.block) || {}).label;
  }
  await db('suggestions').where({ id: r.id }).update(up);
  label = label || (changes.labels(JSON.parse(doc.draft)).get(r.block) || {}).label || 'a paragraph';
  await audit(req, doc.dept_id, `suggestion.${up.status}`, `doc:${doc.id}`, { suggestion: r.id, block: label });
  await N.notify(r.user_id, { cat: 'suggestions', kind: `suggestion.${up.status}`, actor: req.user.id, doc_id: doc.id, link: docLink(doc.id, 'mysuggestions'),
    title: `${req.user.name} ${action === 'done' ? 'marked as handled' : action === 'modify' ? 'accepted with changes' : up.status} your suggested change to ${label} in “${doc.title}”`,
    body: up.decision_reason ? `${action === 'decline' ? 'Reason' : 'Note'}: ${up.decision_reason}` : action === 'accept' || action === 'modify' ? 'It’s in the draft now, and takes effect when the draft is approved and published.' : null });
  res.json({ ok: true, rev: action === 'accept' || action === 'modify' ? doc.draft_rev + 1 : doc.draft_rev });
}));

/* ---------------- the header (RM-14) ---------------- */
// Approvers and department admins change it at any time, even while a draft is with approvers.
app.put('/api/docs/:id/header', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.header) fail(403, 'You need Header and logo to change the header.');
  const next = cleanHeader(req.body.header), prev = headerOf(doc) || {};
  const diff = headerDiff(prev, next);
  if (!Object.keys(diff).length) return res.json({ ok: true, changed: 0 });
  await db('docs').where({ id: doc.id }).update({ header: JSON.stringify(next) });
  await audit(req, doc.dept_id, 'doc.header', `doc:${doc.id}`, { changes: diff });
  res.json({ ok: true, changed: Object.keys(diff).length });
}));
// RM-14.2: header changes, newest first, separate from the versions.
app.get('/api/docs/:id/header-history', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.member) fail(403, 'Only department staff can see the header history.');
  const rows = await db('audit').where({ action: 'doc.header', target: `doc:${doc.id}` }).orderBy('id', 'desc').limit(200);
  const NA = await nameHist(rows.map(r => r.user_id));
  res.json(rows.map(r => { let d = {}; try { d = JSON.parse(r.detail || '{}'); } catch (e) { d = {}; }
    return { at: r.at, by: NA(r.user_id, r.at), from_default: !!d.from_default, changes: Object.entries(d.changes || {}).map(([k, v]) => ({ key: k, label: HEAD_LABEL[k] || k, from: v.from, to: v.to })) }; }));
}));
// RM-14.5: default headers, for the county (site admins) and each department (its approvers and admins).
const pickDefault = h => { const c = cleanHeader(h || {}); return Object.fromEntries(Object.entries(c).filter(([k]) => DEFAULT_KEYS.includes(k))); };
app.get('/api/header-default', wrap(async (req, res) => {
  need(req);
  const county = pickDefault((await N.getSetting('header_default')) || {});
  const ctx = await makeCtx(req.user), depts = await db('departments').orderBy('code');
  res.json({ builtin: BUILTIN_HEADER, county, can_county: !!req.user.is_admin,
    depts: depts.filter(d => can(ctx, d.id, 'header')).map(d => ({ id: d.id, code: d.code, name: d.name, header: (() => { try { return pickDefault(JSON.parse(d.header_default || '{}')); } catch (e) { return {}; } })() })) });
}));
app.put('/api/header-default', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can set the county default header.');
  const h = pickDefault(req.body.header), prev = (await N.getSetting('header_default')) || {};
  await N.putSetting('header_default', h);
  await audit(req, null, 'header.default', 'county', { changes: headerDiff(prev, h) });
  res.json({ ok: true });
}));
async function deptForDefault(req) {
  need(req);
  const d = await db('departments').where({ id: Number(req.params.did) }).first();
  if (!d) fail(404, 'Department not found.');
  const ctx = await makeCtx(req.user);
  if (!can(ctx, d.id, 'header')) fail(403, 'You need Header and logo in that department to change its default header.');
  return d;
}
app.put('/api/depts/:did/header-default', wrap(async (req, res) => {
  const d = await deptForDefault(req), h = pickDefault(req.body.header);
  let prev = {}; try { prev = JSON.parse(d.header_default || '{}'); } catch (e) { prev = {}; }
  await db('departments').where({ id: d.id }).update({ header_default: Object.keys(h).length ? JSON.stringify(h) : null });
  await audit(req, d.id, 'header.default', `dept:${d.id}`, { changes: headerDiff(prev, h) });
  res.json({ ok: true });
}));
// RM-14.6: apply the department's default to existing documents. With preview, nothing changes:
// it lists which documents would change and what.
app.post('/api/depts/:did/header-default/apply', wrap(async (req, res) => {
  const d = await deptForDefault(req);
  const def = await defaultHeader(d.id, 'other');
  const docs = await db('docs').where({ dept_id: d.id }).whereNull('deleted_at').orderBy('title');
  const want = Array.isArray(req.body.doc_ids) ? new Set(req.body.doc_ids.map(Number)) : null;
  const out = [];
  for (const doc of docs) {
    const cur = headerOf(doc) || {}, next = { ...cur, ...Object.fromEntries(DEFAULT_KEYS.map(k => [k, def[k]])) };
    const diff = headerDiff(cur, next);
    out.push({ id: doc.id, title: doc.title, changes: Object.entries(diff).map(([k, v]) => ({ key: k, label: HEAD_LABEL[k] || k, from: v.from, to: v.to })) });
    if (!req.body.preview && want && want.has(doc.id) && Object.keys(diff).length) {
      await db('docs').where({ id: doc.id }).update({ header: JSON.stringify(next) });
      await audit(req, d.id, 'doc.header', `doc:${doc.id}`, { changes: diff, from_default: true });
    }
  }
  res.json({ docs: out, applied: req.body.preview ? 0 : out.filter(x => want && want.has(x.id) && x.changes.length).length });
}));

/* ---------------- change drafts (RM-10) ---------------- */
// Start one: the subsections it covers (existing ones, or new ones placed after a given one).
app.post('/api/docs/:id/change-drafts', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access to start a change draft.');
  if (!doc.latest_version) fail(409, 'Publish the document once before starting change drafts.');
  const title = str(req.body.title, 200);
  if (!title) fail(400, 'Give the change draft a name, such as “3.16 Dress Code update, June 2026”.');
  const latest = await versionContent(doc.id, doc.latest_version);
  const ids = [...new Set((Array.isArray(req.body.subs) ? req.body.subs : []).map(x => str(x, 40)).filter(Boolean))];
  ids.forEach(id => { if (!D.findSub(latest, id)) fail(400, 'One of those subsections isn’t in the current version. Subsections added in the full draft can’t be published on their own until the full draft is.'); });
  const fresh = (Array.isArray(req.body.new) ? req.body.new : []).slice(0, 20).map(n => ({ title: str(n && n.title, 200), sec: str(n && n.sec, 40), after: n && n.after ? str(n.after, 40) : null }));
  fresh.forEach(n => { if (!n.title) fail(400, 'Give each new subsection a title.'); if (!latest.secs.some(x => x.id === n.sec)) fail(400, 'Pick the section each new subsection goes in.'); });
  if (!ids.length && !fresh.length) fail(400, 'Pick at least one subsection to change, or add a new one.');
  // Two change drafts can't cover the same subsection at the same time.
  const busy = {};
  (await db('change_drafts').where({ doc_id: doc.id }).whereIn('state', ['editing', 'submitted'])).forEach(r => JSON.parse(r.subs).forEach(id => { busy[id] = r.title; }));
  const taken = ids.filter(id => busy[id]);
  if (taken.length) fail(409, `${taken.map(id => `“${D.findSub(latest, id).u.title}”`).join(', ')} ${taken.length > 1 ? 'are' : 'is'} already in the change draft “${busy[taken[0]]}”.`);
  let memoId = null;
  if (req.body.memo_id) { const m = await db('memos').where({ id: str(req.body.memo_id, 40), doc_id: doc.id }).first(); if (!m) fail(404, 'Memo not found.'); memoId = m.id; }
  const subs = [], places = {}, overlay = { subs: {}, refs: [] }, baseSigs = {};
  ids.forEach(id => { const f = D.findSub(latest, id); subs.push(id); places[id] = D.placeOf(latest, id); overlay.subs[id] = D.stamped(f.u); baseSigs[id] = changes.sig(f.u); });
  fresh.forEach(n => { const id = 'u' + uid(); subs.push(id); places[id] = { sec: n.sec, after: n.after }; overlay.subs[id] = { id, title: n.title, by: '', date: '', blocks: [] }; baseSigs[id] = 'new'; });
  const [id] = (await db('change_drafts').insert({ doc_id: doc.id, title, subs: JSON.stringify(subs), places: JSON.stringify(places), overlay: JSON.stringify(overlay), base_sigs: JSON.stringify(baseSigs),
    base_version: doc.latest_version, memo_id: memoId, created_by: req.user.id, created_at: now(), updated_by: req.user.id, updated_at: now() }).returning('id')).map(r => r.id ?? r);
  await audit(req, doc.dept_id, 'change.start', `doc:${doc.id}`, { change: id, title, subs: ids.length, new: fresh.length, memo: memoId || undefined });
  res.json({ id });
}));
app.put('/api/docs/:id/change-drafts/:cid', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access.');
  const t = await target(doc, req.params.cid);
  const title = str(req.body.title, 200);
  if (!title) fail(400, 'Give the change draft a name.');
  await t.set({ title });
  res.json({ ok: true });
}));
// Cancel a change draft that won't be published. Its text stays in the activity log only.
app.delete('/api/docs/:id/change-drafts/:cid', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  const t = await target(doc, req.params.cid);
  if (t.cd.from_full && (acc.edit || acc.approve)) return sectionBack(req, res, doc, t, 'takeback');
  await sentBlock(doc, 'Cancel this change draft', t.id);
  if (!acc.approve && !(acc.edit && t.cd.created_by === req.user.id)) fail(403, 'Only the person who started it, or an approver, can cancel a change draft.');
  await t.set({ state: 'cancelled', closed_at: now() });
  await db('assignments').where({ doc_id: doc.id, change_id: t.id }).whereIn('status', ['open', 'submitted']).update({ status: 'withdrawn', closed_at: now() });
  await audit(req, doc.dept_id, 'change.cancel', `doc:${doc.id}`, { change: t.id, title: t.title });
  res.json({ ok: true });
}));
/* ----- sending one Section for approval on its own -----
   While a draft is being edited (the full draft, or a change draft that covers several Sections), an
   editor can mark one Section (I, II, ...) complete and send it for approval on its own. Its changed
   subsections become a change draft that's already waiting for approval (from_full, with parent_id
   when it came from a change draft). From the full draft they stay there, locked; from a change draft
   they move out of it while they wait. The approver can publish it on its own now (like any change
   draft), approve it back into the draft it came from (signed off there, to go out with the rest), or
   send it back. Sending back, or an editor taking it back, returns it to that draft for more edits. */
const ROMAN = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
const roman = n => ROMAN.reduce((r, [v, s]) => { while (n >= v) { r += s; n -= v; } return r; }, '');
function secName(doc, content, secId) {
  let n = (Number((headerOf(doc) || {}).start || (content.meta || {}).start) || 1) - 1;
  for (const s of content.secs) { if (!s.pre) n++; if (s.id === secId) return s.pre ? `Preamble${s.title ? ': ' + s.title : ''}` : `Section ${roman(n)}${s.title ? ': ' + s.title : ''}`; }
  return 'Section';
}
// Sections waiting for a decision that came from this draft (cid null = the full draft): subsection id -> holder.
async function sentSubs(doc, cid = null) {
  const out = {};
  (await db('change_drafts').where({ doc_id: doc.id, from_full: true }).whereIn('state', ['editing', 'submitted']).where(w => (cid ? w.where({ parent_id: cid }) : w.whereNull('parent_id'))))
    .forEach(r => JSON.parse(r.subs).forEach(id => { out[id] = { id: r.id, title: r.title }; }));
  return out;
}
const sentBlock = async (doc, what, cid = null) => {
  const S = await sentSubs(doc, cid), t = Object.values(S)[0];
  if (t) fail(409, `“${t.title}” is waiting for approval on its own. ${what} once an approver has decided on it, or take it back first.`);
};
app.post('/api/docs/:id/sections/:sec/send', wrap(async (req, res) => {
  const cid = cidOf(req);
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access to send a section for approval.');
  if (!doc.latest_version) fail(409, 'The first version goes out whole. Send the full draft for approval; sections can go on their own after that.');
  const t = await target(doc, cid);
  if (t.state !== 'editing') fail(409, `${t.kind === 'change' ? 'This change draft' : 'The full draft'} is already waiting for approval.`);
  if (t.conflicts.length) fail(409, 'Some subsections were also changed in a newer version. Choose which text to keep in each first.');
  const draft = t.content, latest = t.kind === 'change' ? t.base : await versionContent(doc.id, doc.latest_version);
  const sec = draft.secs.find(s => s.id === str(req.params.sec, 40));
  if (!sec) fail(404, 'That section isn’t in the draft.');
  const mine = id => t.kind === 'full' || t.covered.has(id);
  const ids = new Set(sec.subs.map(u => u.id).filter(mine));
  const all = changes.changedSubs(latest, draft);
  const changed = all.filter(c => ids.has(c.id) && c.kind !== 'removed');
  const removed = t.kind === 'full' ? all.filter(c => c.kind === 'removed' && (latest.secs.find(s => s.id === sec.id) || { subs: [] }).subs.some(u => u.id === c.id)) : [];
  if (!changed.length) fail(400, `Nothing in ${secName(doc, draft, sec.id)} differs from the current version${removed.length ? ' except subsections removed from it, which go out with the full draft' : ''}.`);
  if (t.kind === 'full') {
    const busy = {};
    (await db('change_drafts').where({ doc_id: doc.id }).whereIn('state', ['editing', 'submitted'])).forEach(r => JSON.parse(r.subs).forEach(id => { busy[id] = r.title; }));
    const taken = changed.filter(c => busy[c.id]);
    if (taken.length) fail(409, `${taken.map(c => `“${c.title}”`).join(', ')} ${taken.length > 1 ? 'are' : 'is'} already in the change draft “${busy[taken[0].id]}”.`);
  }
  const subs = [], places = {}, overlay = { subs: {}, refs: [] }, baseSigs = {};
  // in the draft's order, so new subsections land where the editor put them
  sec.subs.filter(u => changed.some(c => c.id === u.id)).forEach(u => {
    const old = D.findSub(latest, u.id);
    subs.push(u.id); overlay.subs[u.id] = D.clone(u);
    if (t.kind === 'change') { places[u.id] = t.cd.places[u.id] || D.placeOf(old ? latest : draft, u.id); baseSigs[u.id] = t.cd.base_sigs[u.id] || (old ? changes.sig(old.u) : 'new'); }
    else { places[u.id] = D.placeOf(old ? latest : draft, u.id); baseSigs[u.id] = old ? changes.sig(old.u) : 'new'; }
  });
  const have = new Set((latest.refs || []).map(r => r.key));
  overlay.refs = (draft.refs || []).filter(r => r && r.key && !have.has(r.key)).map(D.clone);
  const note = str(req.body.note, 2000), at = now();
  const title = secName(doc, draft, sec.id) + (t.kind === 'change' ? ` (from “${t.title}”)` : '');
  let id;
  await db.transaction(async trx => {
    [id] = (await trx('change_drafts').insert({ doc_id: doc.id, title, subs: JSON.stringify(subs), places: JSON.stringify(places), overlay: JSON.stringify(overlay), base_sigs: JSON.stringify(baseSigs),
      base_version: doc.latest_version, memo_id: t.kind === 'change' ? t.cd.memo_id : null, created_by: req.user.id, created_at: at, updated_by: req.user.id, updated_at: at, from_full: true, sec_id: sec.id,
      parent_id: t.kind === 'change' ? t.id : null, state: 'submitted', submitted_by: req.user.id, submitted_at: at, state_note: note || null })).map(r => r.id ?? r);
    if (t.kind === 'change') { // the subsections move out of the change draft while they wait
      const cd = t.cd, rv = { ...cd.reviews };
      subs.forEach(x => { delete cd.overlay.subs[x]; delete cd.places[x]; delete cd.base_sigs[x]; delete rv[x]; });
      await trx('change_drafts').where({ id: t.id }).update({ subs: JSON.stringify(cd.subs.filter(x => !subs.includes(x))), overlay: JSON.stringify(cd.overlay), places: JSON.stringify(cd.places),
        base_sigs: JSON.stringify(cd.base_sigs), reviews: JSON.stringify(rv), rev: cd.rev + 1, updated_by: req.user.id, updated_at: at });
    }
  });
  await audit(req, doc.dept_id, 'section.send', `doc:${doc.id}`, { change: id, title, subs: subs.length, from: t.kind === 'change' ? t.id : 'full', note: note || undefined, removed_stay: removed.length || undefined });
  const tt = { kind: 'change', id, title, approvals: [] }, chain = chainOf(doc);
  if (chain) await chainTurn(req, doc, tt, chainState(chain, [], null), note);
  else await N.notify(await N.docMembers(doc, 'approve'), { cat: 'drafts', kind: 'draft.submitted', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, id),
    title: `${req.user.name} sent ${title} of “${doc.title}” for approval: publish it on its own, or approve it into ${t.kind === 'change' ? 'its change draft' : 'the full draft'}`, body: note || null });
  res.json({ id, title, subs: subs.length, removed: removed.length });
}));
// The draft a Section came from: the full draft, or its change draft (which must still be open).
async function parentOf(doc, t) {
  if (!t.cd.parent_id) { const fresh = await getDoc(doc.id); return { kind: 'full', fresh, draft: JSON.parse(fresh.draft) }; }
  const row = await db('change_drafts').where({ id: t.cd.parent_id, doc_id: doc.id }).first();
  if (!row || !SUB_STATE[row.state]) fail(409, `The change draft it came from was ${row ? row.state : 'removed'}. Publish it on its own instead, or cancel it.`);
  return { kind: 'change', cd: D.parse(row) };
}
// Put the Section's subsections back into the draft it came from; with sign-offs when approved into it.
async function backInto(req, doc, t, p, sign) {
  const rows = [];
  if (p.kind === 'full') {
    const draft = p.draft;
    for (const id of t.cd.subs) {
      const u = D.findSub(t.content, id), m = D.findSub(draft, id);
      if (!u) continue;
      if (m) m.sec.subs[m.idx] = D.clone(u.u); else D.place(draft, D.clone(u.u), t.cd.places[id]);
    }
    const keys = new Set((draft.refs || []).map(r => r.key));
    (t.content.refs || []).forEach(r => { if (!keys.has(r.key)) { (draft.refs = draft.refs || []).push(r); keys.add(r.key); } });
    const up = { draft: JSON.stringify(draft), draft_rev: p.fresh.draft_rev + 1, updated_by: req.user.id, updated_at: now() };
    let signed = 0;
    if (sign) {
      const rv = reviewsOf(p.fresh), { list } = await reviewState(p.fresh, draft, rv);
      list.filter(c => t.cd.subs.includes(c.id)).forEach(c => { rv[c.id] = sign(c.sig); signed++; });
      up.reviews = JSON.stringify(rv);
    }
    rows.push(['docs', { id: doc.id }, up]);
    return { rows, signed, rev: up.draft_rev };
  }
  const cd = p.cd, rv = { ...cd.reviews };
  let signed = 0;
  for (const id of t.cd.subs) {
    const u = D.findSub(t.content, id);
    if (!u) continue;
    if (!cd.subs.includes(id)) cd.subs.push(id);
    cd.overlay.subs[id] = D.clone(u.u); cd.places[id] = t.cd.places[id]; cd.base_sigs[id] = t.cd.base_sigs[id];
    if (sign) { rv[id] = sign(changes.sig(u.u)); signed++; }
  }
  const keys = new Set((cd.overlay.refs || []).map(r => r.key));
  (t.cd.overlay.refs || []).forEach(r => { if (!keys.has(r.key)) { (cd.overlay.refs = cd.overlay.refs || []).push(r); keys.add(r.key); } });
  rows.push(['change_drafts', { id: cd.id }, { subs: JSON.stringify(cd.subs), overlay: JSON.stringify(cd.overlay), places: JSON.stringify(cd.places), base_sigs: JSON.stringify(cd.base_sigs),
    reviews: JSON.stringify(rv), rev: cd.rev + 1, updated_by: req.user.id, updated_at: now() }]);
  return { rows, signed, rev: cd.rev + 1, parent: cd };
}
const whereFrom = p => (p.kind === 'full' ? 'the full draft' : `the change draft “${p.cd.title}”`);
async function sectionBack(req, res, doc, t, how) {
  const note = str(req.body.note, 2000), p = await parentOf(doc, t);
  const b = await backInto(req, doc, t, p, null);
  await db.transaction(async trx => {
    for (const [tb, w, up] of b.rows) await trx(tb).where(w).update(up);
    await trx('change_drafts').where({ id: t.id }).update({ state: how === 'return' ? 'returned' : 'taken back', closed_at: now(), state_note: note || null });
    await trx('assignments').where({ doc_id: doc.id, change_id: t.id }).whereIn('status', ['open', 'submitted']).update({ status: 'withdrawn', closed_at: now() });
  });
  await audit(req, doc.dept_id, how === 'return' ? 'section.return' : 'section.takeback', `doc:${doc.id}`, { change: t.id, title: t.title, into: p.kind === 'full' ? 'full' : p.cd.id, note: note || undefined });
  const who = how === 'return' ? [t.submitted_by, ...(await N.docMembers(doc, 'edit'))] : await N.docMembers(doc, 'approve');
  await N.notify(who, { cat: 'drafts', kind: how === 'return' ? 'draft.returned' : 'section.takeback', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, p.kind === 'full' ? null : p.cd.id),
    title: how === 'return' ? `${req.user.name} sent ${t.title} of “${doc.title}” back for more edits. It’s in ${whereFrom(p)} again` : `${req.user.name} took ${t.title} of “${doc.title}” back into ${whereFrom(p)}. Nothing more is needed from you on it for now`, body: note || null });
  res.json({ ok: true, rev: b.rev, into: p.kind === 'full' ? null : p.cd.id });
}
app.post('/api/docs/:id/change-drafts/:cid/take-back', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit && !acc.approve) fail(403, 'You need editor access.');
  const t = await target(doc, req.params.cid);
  if (!t.cd.from_full) fail(409, 'Only a section sent on its own can be taken back.');
  return sectionBack(req, res, doc, t, 'takeback');
}));
// Approve it into the draft it came from: its subsections are signed off there and go out with the rest.
app.post('/api/docs/:id/change-drafts/:cid/merge', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can approve a section into its draft.');
  const act = actingFor(acc, req.body.for);
  if (act.error) fail(403, act.error);
  const t = await target(doc, req.params.cid);
  if (!t.cd.from_full) fail(409, 'Only a section sent on its own can be approved into its draft. Publish this change draft instead.');
  if (t.state !== 'submitted') fail(409, 'It has to be waiting for approval to be approved.');
  const note = str(req.body.note, 2000), p = await parentOf(doc, t);
  const b = await backInto(req, doc, t, p, sig => ({ sig, by: req.user.id, name: actName(req, act), for_id: act.for ? act.for.id : null, at: now() }));
  await db.transaction(async trx => {
    for (const [tb, w, up] of b.rows) await trx(tb).where(w).update(up);
    await trx('change_drafts').where({ id: t.id }).update({ state: 'merged', closed_at: now(), state_note: note || null });
    await trx('assignments').where({ doc_id: doc.id, change_id: t.id }).whereIn('status', ['open', 'submitted']).update({ status: 'withdrawn', closed_at: now() });
  });
  await audit(req, doc.dept_id, 'section.merge', `doc:${doc.id}`, { change: t.id, title: t.title, into: p.kind === 'full' ? 'full' : p.cd.id, signed: b.signed, note: note || undefined, ...forOf(act) });
  await N.notify([t.submitted_by, ...(await N.docMembers(doc, 'edit'))], { cat: 'drafts', kind: 'section.merged', actor: req.user.id, doc_id: doc.id, link: docLinkC(doc.id, p.kind === 'full' ? null : p.cd.id),
    title: `${actName(req, act)} approved ${t.title} of “${doc.title}” into ${whereFrom(p)}. It’s signed off there and will be published with the rest`, body: note || null });
  res.json({ ok: true, signed: b.signed, rev: b.rev, into: p.kind === 'full' ? null : p.cd.id });
}));

// Pick which text to keep where a published change and a draft changed the same subsection.
// choice "theirs": the newly published text; "mine": what this draft has. Keeping the draft's
// text means it differs from the published version, so it needs sign-off like any other change.
app.post('/api/docs/:id/conflicts/:sub', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit) fail(403, 'You need editor access.');
  const t = await target(doc, cidOf(req));
  if (t.state !== 'editing') fail(423, 'This draft is waiting for approval. Send it back for edits first.');
  const c = t.conflicts.find(x => x.sub === req.params.sub);
  if (!c) fail(404, 'Nothing to choose for that subsection.');
  const choice = req.body.choice === 'theirs' ? 'theirs' : 'mine';
  const rest = t.conflicts.filter(x => x !== c);
  if (t.kind === 'full') {
    const draft = t.content, f = D.findSub(draft, c.sub);
    if (choice === 'theirs') { if (f) f.sec.subs[f.idx] = D.clone(c.theirs); else D.place(draft, D.clone(c.theirs), c.place); }
    await t.set({ content: draft, rev: t.rev + 1, conflicts: rest, updated_by: req.user.id, updated_at: now() });
  } else {
    const cd = t.cd;
    if (choice === 'theirs') {
      if (c.theirs) cd.overlay.subs[c.sub] = D.clone(c.theirs);
      else { cd.subs = cd.subs.filter(x => x !== c.sub); delete cd.overlay.subs[c.sub]; } // accept the removal
    }
    if (c.theirs) cd.base_sigs[c.sub] = changes.sig(c.theirs);
    await t.set({ overlay: cd.overlay, subs: cd.subs, base_sigs: cd.base_sigs, rev: t.rev + 1, conflicts: rest, updated_by: req.user.id, updated_at: now() });
  }
  await audit(req, doc.dept_id, 'draft.conflict', `doc:${doc.id}`, { sub: c.sub, choice, change: t.id || undefined });
  res.json({ ok: true, rev: t.rev + 1 });
}));

/* ---------------- editions: full review, signed copies, edition history (RM-11) ---------------- */
// Mark the document as fully reviewed and current with no changes: a new edition, same text.
app.post('/api/docs/:id/full-review', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can mark a full review.');
  req.act = actingFor(acc, req.body.for);
  if (req.act.error) fail(403, req.act.error);
  if (!doc.latest_version) fail(409, 'Publish the document first.');
  const last = await db('doc_versions').where({ doc_id: doc.id, version: doc.latest_version }).first();
  const num = await nextNumbers(doc, true), version = doc.latest_version + 1, note = str(req.body.note, 2000);
  // Never ahead of an approved version that hasn't taken effect yet.
  let eff = last.effective_on && last.effective_on > today() ? last.effective_on : null;
  await db('doc_versions').insert({ doc_id: doc.id, version, content: last.content, note: note || null, submitted_by: null, published_by: req.user.id, published_at: now(), effective_on: eff,
    ...num, full_review: true, changed: 0, title: 'Full review, no changes', published_for: forId(req) });
  if (!eff) await db('docs').where({ id: doc.id }).update({ published_version: version });
  await audit(req, doc.dept_id, 'doc.full_review', `doc:${doc.id}`, { version, ...num, note, ...forOf(req.act) });
  res.json({ version, ...num });
}));
app.post('/api/docs/:id/versions/:v/signed', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.approve) fail(403, 'Only approvers can attach a signed copy.');
  const v = await db('doc_versions').where({ doc_id: doc.id, version: Number(req.params.v) }).first();
  if (!v) fail(404, 'Version not found.');
  let file = null, restricted = false;
  if (req.body.file_id) {
    file = await db('files').where({ id: str(req.body.file_id, 40), doc_id: doc.id }).first();
    if (!file || file.mime !== 'application/pdf') fail(400, 'Attach the signed copy as a PDF.');
    // A signed copy of a change to a department-only part stays with department staff.
    const prev = v.version > 1 ? await versionContent(doc.id, v.version - 1) : { secs: [] }, cur = JSON.parse(v.content);
    restricted = changes.changedSubs(prev, cur).some(c => { const a = D.findSub(cur, c.id), b = D.findSub(prev, c.id); return (a && (a.u.restricted || a.sec.restricted)) || (b && (b.u.restricted || b.sec.restricted)); });
  }
  await db('doc_versions').where({ id: v.id }).update({ signed_file: file ? file.id : null, signed_restricted: restricted });
  await audit(req, doc.dept_id, file ? 'version.signed' : 'version.signed_remove', `doc:${doc.id}`, { version: v.version, file: file ? file.name : undefined });
  res.json({ ok: true });
}));
// Every version in the current edition up to the one being read, for the summary of changes (RM-11.4).
app.get('/api/docs/:id/edition', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  const max = acc.member ? doc.latest_version || 0 : doc.published_version || 0;
  const upto = Math.min(Number(req.query.upto) || max, max);
  if (!upto) fail(404, 'Nothing published yet.');
  const meta = await db('doc_versions').where({ doc_id: doc.id }).andWhere('version', '<=', upto).orderBy('version').select('version', 'edition', 'change_no', 'title', 'note', 'effective_on', 'published_at', 'published_by', 'signed_file', 'signed_restricted', 'full_review', 'changed');
  const start = [...meta].reverse().find(r => r.change_no === 0) || meta[0];
  const vs = await readableVersions(doc, acc, upto);
  const NA = await nameHist(meta.map(r => r.published_by));
  const keepFrom = Math.max(1, start.version);
  res.json({ start: start.version, versions: meta.filter(r => r.version >= keepFrom).map(r => ({ version: r.version, edition: r.edition || 1, change_no: r.change_no || 0, title: r.title, note: acc.member ? r.note : undefined,
    date: vday(r), by: NA(r.published_by, r.published_at), signed: !!r.signed_file && (!acc.onlySubs && (acc.seeRestricted || !r.signed_restricted)) ? r.signed_file : null, full_review: !!r.full_review,
    content: (vs.find(x => x.version === r.version) || {}).content })) });
}));

app.get('/api/docs/:id/versions', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.member && !acc.readPublished) fail(403, 'You can’t see this document’s history.');
  let q = db('doc_versions').where({ doc_id: doc.id }).orderBy('version', 'desc').select('version', 'note', 'published_by', 'submitted_by', 'published_at', 'effective_on', 'edition', 'change_no', 'title', 'full_review', 'changed', 'change_id', 'signed_file', 'signed_restricted', 'approvals', 'published_for');
  if (!acc.member) q = q.andWhere('version', '<=', doc.published_version || 0);
  const rows = await q;
  const nm = await names(rows.flatMap(r => [r.published_by, r.submitted_by, r.published_for])), NA = await nameHist(rows.flatMap(r => [r.published_by, r.published_for]));
  res.json(rows.map(r => ({ version: r.version, note: acc.member ? r.note : undefined, published_at: r.published_at, effective_on: r.effective_on, current: r.version === doc.published_version, published_by: pubBy(r, NA), submitted_by: acc.member ? nm[r.submitted_by] || '' : undefined,
    edition: r.edition || 1, change_no: r.change_no || 0, title: r.title, full_review: !!r.full_review, changed: r.changed, change_id: r.change_id,
    approvals: acc.member || acc.docRole ? D.J(r.approvals, []).map(x => ({ step: x.step, name: x.name, for_name: x.for_name, at: x.at, note: x.note })) : undefined,
    signed: r.signed_file && (!acc.onlySubs && (acc.seeRestricted || !r.signed_restricted)) ? r.signed_file : null })));
}));

// Versions this reader may compare, oldest first, with restricted parts removed when needed.
async function readableVersions(doc, acc, upto) {
  const max = acc.member ? doc.latest_version || 0 : doc.published_version || 0;
  const rows = await db('doc_versions').where({ doc_id: doc.id }).andWhere('version', '<=', Math.min(upto || max, max)).orderBy('version');
  const NA = await nameHist(rows.map(r => r.published_by));
  return rows.map(r => {
    let content = JSON.parse(r.content);
    content = visibleTo(acc, content).content;
    return { version: r.version, content, effective_on: r.effective_on, published_at: r.published_at, by: NA(r.published_by, r.published_at) };
  });
}

// Everything needed to mark changes since an older version: that version's text, and the
// reasons recorded in each version after it.
app.get('/api/docs/:id/changes', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  const since = Number(req.query.since), upto = Number(req.query.upto) || undefined;
  const vs = await readableVersions(doc, acc, upto);
  const base = vs.find(v => v.version === since);
  if (!base) fail(404, 'Version not found.');
  const notes = [];
  vs.filter(v => v.version > since).forEach(v => v.content.secs.forEach(s => s.subs.forEach(u => { if (u.note) notes.push({ version: v.version, sub: u.id, note: u.note }); })));
  res.json({ since, base: base.content, base_date: base.effective_on || base.published_at.slice(0, 10), notes });
}));

// When did this paragraph change? Its history across every version the reader can see.
app.get('/api/docs/:id/trace/:node', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  const vs = await readableVersions(doc, acc);
  res.json(changes.trace(vs, str(req.params.node, 40)));
}));

/* ---------------- memos ---------------- */
const MEMO_FIELDS = ['no', 'title', 'date', 'days', 'review', 'link', 'body', 'targets', 'file'];
app.put('/api/docs/:id/memos/:mid', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  const action = req.body.action || 'save';
  const row = await db('memos').where({ id: req.params.mid, doc_id: doc.id }).first();
  const cur = row ? JSON.parse(row.data) : null;
  const t = today();
  let m;
  if (action === 'save') {
    if (!acc.memoWrite) fail(403, 'You need to be able to write memos.');
    const d = req.body.data || {};
    m = { ...(cur || {}), log: (cur && cur.log) || [] };
    MEMO_FIELDS.forEach(f => { if (d[f] !== undefined) m[f] = d[f]; });
    m.no = str(m.no, 80); if (!m.no) fail(400, 'Give the memo a number.');
    m.title = str(m.title); m.body = typeof m.body === 'string' ? m.body.slice(0, 50000) : '';
    m.date = isDate(m.date) ? m.date : t; m.review = isDate(m.review) ? m.review : addDays(m.date, 365);
    m.days = Math.max(0, parseInt(m.days, 10) || 0); m.expires = m.days ? addDays(m.date, m.days) : '';
    m.targets = Array.isArray(m.targets) ? m.targets.map(x => str(x, 40)).filter(Boolean) : [];
    m.link = str(m.link, 500);
    if (m.file && !(await db('files').where({ id: m.file.id, doc_id: doc.id }).first())) m.file = null;
    m.log.push({ d: t, a: cur ? 'Edited' : 'Created', by: req.user.name });
  } else {
    if (!acc.memoDecide) fail(403, 'You need to be able to decide memos to adopt, extend, rescind or close them.');
    if (!cur) fail(404, 'Memo not found.');
    if (action === 'adopt') req.labor = await H.laborCheck(req, doc); // RM-05.3
    m = { ...cur, log: cur.log || [] };
    const say = a => m.log.push({ d: t, a, by: req.user.name });
    if (action === 'adopt') { m.state = 'adopted'; m.closed = t; say('Adopted into the document'); }
    else if (action === 'rescind') { m.state = 'rescinded'; m.closed = t; say('Rescinded'); }
    else if (action === 'expire') { m.state = 'expired'; m.closed = t; say('Expiry confirmed'); }
    else if (action === 'restore') { delete m.state; delete m.closed; say('Restored'); }
    else if (action === 'extend') { m.review = addDays(t, 365); if (m.days) m.expires = addDays(t, m.days); say(m.days ? `Extended ${m.days} days` : 'Extended 1 year'); }
    else fail(400, 'Unknown action.');
  }
  const data = JSON.stringify({ ...m, id: undefined });
  if (row) await db('memos').where({ id: row.id }).update({ data, updated_by: req.user.id, updated_at: now() });
  else await db('memos').insert({ id: str(req.params.mid, 40) || uid(), doc_id: doc.id, data, created_by: req.user.id, created_at: now() });
  await audit(req, doc.dept_id, `memo.${action}`, `doc:${doc.id}`, { memo: m.no });
  if (action === 'adopt') await H.laborRecord(req, doc, { memo_id: str(req.params.mid, 40), memo_no: m.no }, req.labor);
  if (!cur || ['adopt', 'rescind', 'extend'].includes(action)) {
    const verb = !cur ? 'was added to' : action === 'adopt' ? 'was adopted into' : action === 'rescind' ? 'was rescinded from' : 'was extended on';
    await N.notify(await N.followersOf(doc), { cat: 'following', kind: `memo.${cur ? action : 'added'}`, actor: req.user.id, doc_id: doc.id, link: `#doc-${doc.id}-memo-${encodeURIComponent(m.id)}`, title: `Memo ${m.no} ${verb} “${doc.title}”` });
  }
  res.json({ ...m, id: req.params.mid });
}));

app.delete('/api/docs/:id/memos/:mid', wrap(async (req, res) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.memoDecide) fail(403, 'You need to be able to decide memos to delete one.');
  const row = await db('memos').where({ id: req.params.mid, doc_id: doc.id }).first();
  if (!row) fail(404, 'Memo not found.');
  const m = JSON.parse(row.data);
  if (!m.state) fail(409, 'Close the memo (adopt, rescind or confirm expiry) before deleting it.');
  await db('memos').where({ id: row.id }).del();
  await audit(req, doc.dept_id, 'memo.delete', `doc:${doc.id}`, { memo: m.no });
  res.json({ ok: true });
}));

/* ---------------- files (signed memos) ---------------- */
const ALLOWED = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const upload = multer({
  storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, crypto.randomUUID() + (ALLOWED[f.mimetype] || '')) }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) => cb(null, !!ALLOWED[f.mimetype]),
});
app.post('/api/docs/:id/files', wrap(async (req, res, next) => {
  const { doc, acc } = await ctxDoc(req, req.params.id);
  if (!acc.edit && !acc.correct) fail(403, 'You need editor access to upload files.');
  await new Promise((ok, bad) => upload.single('file')(req, res, e => (e ? bad(new HttpError(400, e.code === 'LIMIT_FILE_SIZE' ? 'Files can be up to 25 MB.' : 'That upload didn’t work.')) : ok())));
  if (!req.file) fail(400, 'Upload a PDF, PNG, JPG or WebP file.');
  const isPic = /^image\//.test(req.file.mimetype);
  const id = uid();
  await db('files').insert({ id, doc_id: doc.id, name: str(req.file.originalname, 255) || 'memo.pdf', mime: req.file.mimetype, size: req.file.size, stored: req.file.filename, uploaded_by: req.user.id, created_at: now() });
  await audit(req, doc.dept_id, isPic ? 'picture.upload' : 'file.upload', `doc:${doc.id}`, { name: req.file.originalname });
  res.json({ id, name: req.file.originalname });
}));
app.get('/api/files/:fid', wrap(async (req, res) => {
  need(req);
  const f = await db('files').where({ id: req.params.fid }).first();
  if (!f) fail(404, 'File not found.');
  const { doc, acc } = await ctxDoc(req, f.doc_id);
  if (!acc.readDraft || ((!acc.seeRestricted || acc.onlySubs) && acc.assignment)) {
    // Readers may open a file only through something they can see: a memo, or a picture in a part
    // of the document they can read (a picture in a department-only part stays restricted with it).
    const tag = `[img:${f.id}:`;
    const visible = c => visibleTo(acc, c, acc.assignment ? acc.assignment.subs : []).content;
    let ok = false;
    if (acc.assignment && JSON.stringify(visible(JSON.parse(doc.draft))).includes(tag)) ok = true;
    // reviewers of a change draft can see its pictures (only in the parts they were asked to review, if restricted)
    if (!ok && !acc.member) {
      const cas = await db('assignments').where({ doc_id: doc.id, reviewer_id: req.user.id }).whereNotNull('change_id').whereIn('status', ['open', 'submitted']);
      for (const ca of cas) {
        const t = await target(doc, ca.change_id, { open: false });
        const c = acc.seeRestricted ? t.content : filterRestricted(t.content, new Set(JSON.parse(ca.subs))).content;
        if (JSON.stringify(c).includes(tag)) { ok = true; break; }
      }
    }
    // a signed copy of a published version (RM-10.4), unless it's of a department-only change
    if (!ok) {
      const sv = await db('doc_versions').where({ doc_id: doc.id, signed_file: f.id }).first();
      if (sv && sv.version <= (doc.published_version || 0) && (!acc.onlySubs && (acc.seeRestricted || !sv.signed_restricted))) ok = true;
    }
    // the signed copy of an agreement (RM-39), for everyone who can read it
    if (!ok && doc.agr_signed_file === f.id && acc.readPublished) ok = true;
    // an attachment to a labor relations record (RM-05.5), for those who can see the record
    if (!ok && H.laborFileOk && await H.laborFileOk(req, doc, acc, f.id)) ok = true;
    if (!ok && doc.published_version) {
      const vs = await db('doc_versions').where({ doc_id: doc.id }).andWhere('version', '<=', doc.published_version).select('content');
      ok = vs.some(v => JSON.stringify(visible(JSON.parse(v.content))).includes(tag));
      if (!ok) {
        let memos = await memosOf(doc.id);
        memos = filterMemos(memos, visibleTo(acc, JSON.parse((await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version }).first()).content)).hidden);
        ok = memos.some(m => m.file && m.file.id === f.id);
      }
    }
    if (!ok) fail(404, 'File not found.');
  }
  res.setHeader('Content-Type', f.mime);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Disposition', `inline; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`);
  res.sendFile(path.join(UPLOAD_DIR, f.stored));
}));

/* ---------------- access requests and grants ---------------- */
app.post('/api/requests', wrap(async (req, res) => {
  need(req);
  const deptId = Number(req.body.dept_id), reason = str(req.body.reason, 1000);
  if (!(await db('departments').where({ id: deptId }).first())) fail(404, 'Department not found.');
  if (!reason) fail(400, 'Say who you are and why you need access.');
  if (await db('access_requests').where({ user_id: req.user.id, dept_id: deptId, status: 'pending' }).first()) fail(409, 'You already have a request waiting for that department.');
  await db('access_requests').insert({ user_id: req.user.id, dept_id: deptId, reason, created_at: now() });
  await audit(req, deptId, 'access.request', req.user.username, { reason });
  const dp = await db('departments').where({ id: deptId }).first();
  await N.notify(await N.deciders(deptId), { cat: 'access', kind: 'access.requested', actor: req.user.id, link: '#admin/people/requests', title: `${req.user.name} asked for read access to ${dp.code} documents`, body: `Reason: ${reason}` });
  res.json({ ok: true });
}));

async function adminDepts(req) {
  need(req);
  // RM-23: departments where they hold People and access (every one for a site admin)
  return deptsWith(await makeCtx(req.user, { noDelegation: true }), 'people');
}
// Departments where this person may decide read-access requests and manage read access:
// People and access, or the permission the department's setting names (Approve and publish by default).
async function grantDepts(req) {
  need(req);
  const depts = await db('departments').select('id', 'grant_role');
  const ctx = await makeCtx(req.user, { noDelegation: true });
  return depts.filter(d => can(ctx, d.id, 'people') || can(ctx, d.id, N.GRANT_PERM[d.grant_role || 'approver'])).map(d => d.id);
}
async function mustGrant(req, deptId) {
  if (!(await grantDepts(req)).includes(Number(deptId))) fail(403, 'You can’t decide read access for that department.');
}
async function mustAdmin(req, deptId) {
  const ids = await adminDepts(req);
  if (!ids.includes(Number(deptId))) fail(403, 'You need to be an admin of that department.');
}

app.get('/api/requests', wrap(async (req, res) => {
  const ids = await grantDepts(req);
  const rows = ids.length ? await db('access_requests').join('users', 'users.id', 'access_requests.user_id').join('departments', 'departments.id', 'access_requests.dept_id')
    .whereIn('access_requests.dept_id', ids).andWhere('access_requests.status', 'pending')
    .select('access_requests.*', 'users.name as user_name', 'users.username', 'departments.code as dept_code') : [];
  res.json(rows);
}));

app.post('/api/requests/:rid/decide', wrap(async (req, res) => {
  const r = await db('access_requests').where({ id: Number(req.params.rid) }).first();
  if (!r || r.status !== 'pending') fail(404, 'Request not found.');
  await mustGrant(req, r.dept_id);
  const approve = !!req.body.approve;
  const note = str(req.body.note, 1000);
  await db.transaction(async trx => {
    await trx('access_requests').where({ id: r.id }).update({ status: approve ? 'approved' : 'denied', decided_by: req.user.id, decided_at: now(), decision_note: note || null });
    if (approve) {
      const scope = req.body.scope === 'restricted' ? 'restricted' : 'published';
      const expires = isDate(req.body.expires_on) ? req.body.expires_on : addDays(today(), cfg.get('grant_default_days'));
      // RM-05: whoever approves can mark them as a representative of one of the unions
      const un = Number(req.body.union_id) ? await trx('unions').where({ id: Number(req.body.union_id) }).first() : null;
      await trx('grants').insert({ user_id: r.user_id, dept_id: r.dept_id, scope, expires_on: expires, reason: r.reason, granted_by: req.user.id, created_at: now(), union_id: un ? un.id : null });
    }
  });
  await audit(req, r.dept_id, approve ? 'access.approve' : 'access.deny', `user:${r.user_id}`, { scope: req.body.scope, expires_on: req.body.expires_on, note });
  const rd = await db('departments').where({ id: r.dept_id }).first(), g = approve ? await db('grants').where({ user_id: r.user_id, dept_id: r.dept_id }).orderBy('id', 'desc').first() : null;
  await N.notify(r.user_id, { cat: 'access', kind: approve ? 'access.approved' : 'access.denied', actor: req.user.id, link: '#home',
    title: approve ? `Your request to read ${rd.code} documents was approved, until ${g.expires_on}` : `Your request to read ${rd.code} documents was turned down`, body: note || null });
  res.json({ ok: true });
}));

app.get('/api/grants', wrap(async (req, res) => {
  const ids = await grantDepts(req);
  const rows = ids.length ? await db('grants').join('users', 'users.id', 'grants.user_id').join('departments', 'departments.id', 'grants.dept_id')
    .whereIn('grants.dept_id', ids).andWhere('grants.revoked', false).orderBy('grants.expires_on')
    .select('grants.*', 'users.name as user_name', 'users.username', 'departments.code as dept_code') : [];
  res.json(rows.map(g => ({ ...g, expired: g.expires_on < today() })));
}));

app.put('/api/grants/:gid', wrap(async (req, res) => {
  const g = await db('grants').where({ id: Number(req.params.gid) }).first();
  if (!g) fail(404, 'Grant not found.');
  await mustGrant(req, g.dept_id);
  if (req.body.revoke) { await db('grants').where({ id: g.id }).update({ revoked: true }); await audit(req, g.dept_id, 'access.revoke', `user:${g.user_id}`); }
  else {
    const up = {};
    if (isDate(req.body.expires_on)) up.expires_on = req.body.expires_on;
    if (['published', 'restricted'].includes(req.body.scope)) up.scope = req.body.scope;
    await db('grants').where({ id: g.id }).update(up);
    await audit(req, g.dept_id, 'access.change', `user:${g.user_id}`, up);
  }
  res.json({ ok: true });
}));

/* ---------------- users and departments ---------------- */
app.get('/api/admin/users', wrap(async (req, res) => {
  const ids = await adminDepts(req);
  if (!ids.length) fail(403, 'Admins only.');
  const users = (await db('users').select('id', 'username', 'name', 'first_name', 'last_name', 'preferred_name', 'name_check', 'email', 'is_admin', 'active', 'must_change', 'created_at')).sort(NM.byLast);
  const mem = await db('memberships'), mr = await db('member_roles');
  // roles: a one-word summary per department; role_ids: every role they hold there (RM-23.4)
  res.json(users.map(u => ({ ...u, is_admin: !!u.is_admin, active: !!u.active, roles: Object.fromEntries(mem.filter(m => m.user_id === u.id).map(m => [m.dept_id, m.role])),
    role_ids: mr.filter(m => m.user_id === u.id).reduce((o, m) => { (o[m.dept_id] = o[m.dept_id] || []).push(m.role_id); return o; }, {}) })));
}));

app.post('/api/admin/users', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can create accounts.');
  const username = str(req.body.username, 80).toLowerCase(), nm = nameInput(req.body || {}), name = nm.name;
  if (!/^[a-z0-9._-]{2,}$/.test(username)) fail(400, 'Usernames use letters, numbers, dots, dashes or underscores.');
  const email = str(req.body.email, 200);
  if (email && !N.validEmail(email)) fail(400, 'That email address doesn’t look right.');
  // With a welcome email the person sets their own password from a one-time link, so the admin
  // never knows it. Without one, the admin gives a temporary password as before.
  const welcome = !!req.body.send_welcome;
  if (welcome && !email) fail(400, 'Add an email address to send a welcome email.');
  if (welcome && !(await N.mailSettings()).enabled) fail(400, 'Email isn’t set up yet (Admin → Email). Give a temporary password instead.');
  if (!welcome) { const p = auth.passwordProblem(req.body.password); if (p) fail(400, p); }
  if (await db('users').where({ username }).first()) fail(409, 'That username is taken.');
  const pw = welcome ? crypto.randomBytes(24).toString('base64url') : req.body.password;
  const [id] = (await db('users').insert({ username, ...nm, email: email || null, pass_hash: auth.hashPassword(pw), is_admin: !!req.body.is_admin, must_change: !welcome, created_at: now() }).returning('id')).map(r => r.id ?? r);
  await audit(req, null, 'user.create', username, { is_admin: !!req.body.is_admin, welcome: welcome || undefined });
  let sent = false;
  if (welcome) {
    const token = await N.makeToken(id, 'welcome', 24 * 7);
    try {
      await N.sendMail([email], 'Your new account', [cfg.fill(cfg.get('mail_greeting'), { name: nm.first_name }), `${req.user.name} set up a PACT account for you. Your username is ${username}.`,
        'Use the button below to choose your password. The link works once and lasts 7 days.'], `#welcome-${token}`);
      sent = true;
    } catch (e) { await db('users').where({ id }).del().catch(() => {}); fail(502, `The welcome email couldn’t be sent (${e.message}). The account wasn’t created.`); }
  }
  res.json({ id, sent });
}));

app.put('/api/admin/users/:uid', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can change accounts.');
  const u = await db('users').where({ id: Number(req.params.uid) }).first();
  if (!u) fail(404, 'User not found.');
  const up = {};
  // Names change (a typo, a marriage). Approval stamps already published keep the name as it was
  // signed; everything else (reviews, suggestions, the activity log) shows the new one.
  if (req.body.name !== undefined || req.body.first_name !== undefined || req.body.last_name !== undefined) {
    const nm = nameInput(req.body);
    if (nm.name !== u.name) up.name = nm.name;
    if (nm.first_name !== u.first_name) up.first_name = nm.first_name;
    if (nm.last_name !== u.last_name) up.last_name = nm.last_name;
    if (u.name_check) up.name_check = null; // checked
  }
  // RM-47.5: an admin can change or clear a preferred name that isn't appropriate
  if (req.body.preferred_name !== undefined) { const p = str(req.body.preferred_name, 80) || null; if (p !== (u.preferred_name || null)) up.preferred_name = p; }
  if (req.body.username !== undefined) {
    const un = str(req.body.username, 80).toLowerCase();
    if (!/^[a-z0-9._@-]{2,80}$/.test(un)) fail(400, 'Usernames use letters, numbers and . _ - @ only, with no spaces.');
    if (un !== u.username) { if (await db('users').where({ username: un }).first()) fail(409, 'That username is taken.'); up.username = un; }
  }
  if (req.body.is_admin !== undefined) { if (u.id === req.user.id && !req.body.is_admin) fail(400, 'You can’t remove your own site admin role.'); up.is_admin = !!req.body.is_admin; }
  if (req.body.active !== undefined) { if (u.id === req.user.id && !req.body.active) fail(400, 'You can’t deactivate your own account.'); up.active = !!req.body.active; }
  if (req.body.password) { const p = auth.passwordProblem(req.body.password); if (p) fail(400, p); up.pass_hash = auth.hashPassword(req.body.password); up.must_change = true; }
  if (req.body.email !== undefined) { const e = str(req.body.email, 200); if (e && !N.validEmail(e)) fail(400, 'That email address doesn’t look right.'); up.email = e || null; }
  if (!Object.keys(up).length) return res.json({ ok: true });
  await db('users').where({ id: u.id }).update(up);
  if (up.name) { // RM-47.4: keep the old name for records made before today
    if (!(await db('name_history').where({ user_id: u.id }).first())) await db('name_history').insert({ user_id: u.id, name: u.name, since: u.created_at || '1970-01-01' });
    await db('name_history').insert({ user_id: u.id, name: up.name, since: now() });
  }
  if (up.name_check === null && Object.keys(up).length === 1) return res.json({ ok: true });
  if (up.name || up.username) await N.notify(u.id, { cat: 'account', kind: 'account.name', security: true, link: '#account',
    title: up.username ? `Your PACT username is now ${up.username}` : `Your name in PACT is now ${up.name}`,
    body: [up.name && up.username ? `Your name is now ${up.name}.` : '', up.username ? `Sign in with ${up.username} from now on; your password hasn’t changed.` : ''].filter(Boolean).join(' ') || null });
  if (up.pass_hash) await N.notify(u.id, { cat: 'account', kind: 'account.password', security: true, title: `${req.user.name} reset your PACT password`, body: 'Sign in with the temporary password they gave you, then choose your own.', link: '#account' });
  if (up.active === false && u.active) await N.notify(u.id, { cat: 'account', kind: 'account.deactivated', security: true, title: `Your PACT account was turned off by ${req.user.name}`, body: 'Ask an administrator if you think this is a mistake.' });
  if (up.active === false || up.pass_hash) await db('sessions').where({ user_id: u.id }).del();
  if (up.active === false && u.active) await H.flagPerson(req, u.id, 'inactive');
  if (up.active === true && !u.active) await H.unflagPerson(u.id, 'inactive');
  await audit(req, null, 'user.change', u.username, { ...up, pass_hash: up.pass_hash ? 'reset' : undefined, was: up.name || up.username ? { name: up.name ? u.name : undefined, username: up.username ? u.username : undefined } : undefined });
  res.json({ ok: true });
}));

app.post('/api/admin/depts', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can add departments.');
  const code = str(req.body.code, 20).toUpperCase(), name = str(req.body.name, 200);
  if (!code || !name) fail(400, 'Enter a short code and a name.');
  if (await db('departments').where({ code }).first()) fail(409, 'That code is taken.');
  const [id] = (await db('departments').insert({ code, name, created_at: now() }).returning('id')).map(r => r.id ?? r);
  await audit(req, id, 'dept.create', code, { name });
  res.json({ id });
}));

/* ---------------- logos ----------------
   The county logo is the default; a department can use its own. Approvers and admins of a
   department set its logo; site admins set the county logo. Logos are small images stored
   as data URLs and served as files, so every document of a department shows the current one. */
const LOGO_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
function logoValue(v) {
  if (v === null || v === '') return null;
  const m = LOGO_RE.exec(String(v || ''));
  if (!m) fail(400, 'Use a PNG, JPG or WebP image.');
  if (v.length > 2e6) fail(400, 'That image is too large. Use one under about 1.5 MB.');
  return v;
}
function sendLogo(res, v) {
  const m = LOGO_RE.exec(v || '');
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.end(Buffer.from(m[2], 'base64'));
}
app.get('/api/logo/county', wrap(async (req, res) => {
  need(req);
  const c = await db('settings').where({ key: 'county_logo' }).first();
  sendLogo(res, c && c.value);
}));
app.get('/api/logo/dept/:did', wrap(async (req, res) => {
  need(req);
  const d = await db('departments').where({ id: Number(req.params.did) }).select('logo').first();
  if (!d) return res.status(404).end();
  if (d.logo) return sendLogo(res, d.logo);
  const c = await db('settings').where({ key: 'county_logo' }).first();
  sendLogo(res, c && c.value);
}));
app.put('/api/depts/:did/logo', wrap(async (req, res) => {
  const u = need(req), deptId = Number(req.params.did);
  if (!(await db('departments').where({ id: deptId }).select('id').first())) fail(404, 'Department not found.');
  const ctx = await makeCtx(u);
  if (!can(ctx, deptId, 'header')) fail(403, 'You need Header and logo in that department to change its logo.');
  const logo = logoValue(req.body.logo);
  await db('departments').where({ id: deptId }).update({ logo, logo_at: logo ? now() : null });
  await audit(req, deptId, logo ? 'dept.logo' : 'dept.logo.county', `dept:${deptId}`);
  res.json({ ok: true });
}));
app.put('/api/site/logo', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can change the county logo.');
  const logo = logoValue(req.body.logo);
  const row = { key: 'county_logo', value: logo, updated_at: now() };
  if (await db('settings').where({ key: 'county_logo' }).first()) await db('settings').where({ key: 'county_logo' }).update(row);
  else await db('settings').insert(row);
  await audit(req, null, logo ? 'site.logo' : 'site.logo.remove', 'county logo');
  res.json({ ok: true });
}));

app.put('/api/admin/depts/:did', wrap(async (req, res) => {
  const deptId = Number(req.params.did);
  // a site admin renames a department (its code and name)
  if (req.body.code !== undefined || req.body.name !== undefined) {
    need(req); if (!req.user.is_admin) fail(403, 'Only site admins can rename departments.');
    const d = await db('departments').where({ id: deptId }).first();
    if (!d) fail(404, 'Department not found.');
    const code = req.body.code !== undefined ? str(req.body.code, 20).toUpperCase() : d.code, name = req.body.name !== undefined ? str(req.body.name, 200) : d.name;
    if (!code || !name) fail(400, 'Enter a short code and a name.');
    if (code !== d.code && await db('departments').where({ code }).first()) fail(409, 'That code is taken.');
    await db('departments').where({ id: deptId }).update({ code, name });
    await audit(req, deptId, 'dept.rename', `dept:${deptId}`, { from: `${d.code} ${d.name}`, to: `${code} ${name}` });
    if (req.body.grant_role === undefined) return res.json({ ok: true });
  }
  await mustAdmin(req, deptId);
  const role = req.body.grant_role;
  if (!['editor', 'approver', 'admin'].includes(role)) fail(400, 'Choose editors, approvers or admins.');
  await db('departments').where({ id: deptId }).update({ grant_role: role });
  await audit(req, deptId, 'dept.grant_role', `dept:${deptId}`, { grant_role: role });
  res.json({ ok: true });
}));

// One person's role in one department, replacing the roles they had (null removes them). The role is a
// built-in key or a role id. Used one at a time and in bulk (RM-21.8); setRoles (server/roles.js)
// holds the RM-23 safeguards. mode 'add' adds the role to the ones they have.
async function setDeptRole(req, deptId, userId, role, always, mode) {
  const r = role ? await H.roleFor(String(role), deptId) : null;
  let ids = r ? [r.id] : [];
  if (mode === 'add' && r) ids = [...new Set([...(await db('member_roles').where({ user_id: userId, dept_id: deptId })).map(x => x.role_id), r.id])];
  return H.setRoles(req, deptId, userId, ids, { always });
}
app.put('/api/admin/depts/:did/members/:uid', wrap(async (req, res) => {
  const deptId = Number(req.params.did), userId = Number(req.params.uid);
  await mustAdmin(req, deptId);
  await setDeptRole(req, deptId, userId, req.body.role_id || req.body.role || null, true);
  res.json({ ok: true });
}));
// RM-21.8: the same change for many people at once.
app.post('/api/admin/depts/:did/members/bulk', wrap(async (req, res) => {
  const deptId = Number(req.params.did);
  await mustAdmin(req, deptId);
  const ids = [...new Set((Array.isArray(req.body.user_ids) ? req.body.user_ids : []).map(Number).filter(Boolean))];
  if (!ids.length) fail(400, 'Choose at least one person.');
  const role = req.body.role_id || req.body.role || null;
  if (role) await H.roleFor(String(role), deptId);
  if (!req.user.is_admin && ids.includes(req.user.id)) fail(400, 'Leave yourself out: you can’t change your own roles.');
  req.bulk = true;
  let changed = 0;
  for (const id of ids) if (await db('users').where({ id }).first() && await setDeptRole(req, deptId, id, role, false, req.body.mode)) changed++;
  res.json({ ok: true, changed });
}));

app.get('/api/audit', wrap(async (req, res) => {
  const ids = await adminDepts(req);
  if (!ids.length) fail(403, 'Admins only.');
  let q = db('audit').leftJoin('users', 'users.id', 'audit.user_id').leftJoin('departments', 'departments.id', 'audit.dept_id')
    .select('audit.*', 'users.name as user_name', 'departments.code as dept_code').orderBy('audit.id', 'desc').limit(300);
  if (!req.user.is_admin) q = q.whereIn('audit.dept_id', ids);
  const rows = await q, NA = await nameHist(rows.map(r => r.user_id));
  res.json(rows.map(r => ({ ...r, user_name: r.user_id ? NA(r.user_id, r.at) : r.user_name })));
}));

/* ---------------- notifications ---------------- */
app.get('/api/notifications', wrap(async (req, res) => {
  const u = need(req);
  const unread = Number((await db('notifications').where({ user_id: u.id }).whereNull('read_at').count({ n: '*' }))[0].n);
  if (req.query.count) return res.json({ unread });
  const rows = await db('notifications').where({ user_id: u.id }).orderBy('id', 'desc').limit(Math.min(Number(req.query.limit) || 50, 200))
    .select('id', 'cat', 'kind', 'title', 'body', 'link', 'created_at', 'read_at');
  // RM-28: a department admin viewing as someone doesn't see notices about other departments' documents
  if (req.user.__scope) {
    const ids = [...new Set(rows.map(r => (/^#doc-(\d+)/.exec(r.link || '') || [])[1]).filter(Boolean).map(Number))];
    const out = new Set(ids.length ? (await db('docs').whereIn('id', ids).select('id', 'dept_id')).filter(d => !req.user.__scope.has(d.dept_id)).map(d => d.id) : []);
    rows.forEach(r => { const m = /^#doc-(\d+)/.exec(r.link || ''); if (m && out.has(Number(m[1]))) Object.assign(r, { title: 'Outside your departments', body: '', link: null, outside: true }); });
  }
  res.json({ unread, items: rows });
}));
app.post('/api/notifications/read', wrap(async (req, res) => {
  const u = need(req);
  let q = db('notifications').where({ user_id: u.id }).whereNull('read_at');
  if (!req.body.all) q = q.whereIn('id', (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number));
  await q.update({ read_at: now() });
  res.json({ ok: true });
}));
app.get('/api/me/notify', wrap(async (req, res) => {
  const u = need(req), mail = await N.mailSettings(), p = N.prefsOf(u);
  res.json({ email: u.email || '', personal_email: mail.allow_personal ? u.personal_email || '' : undefined, allow_personal: mail.allow_personal, mail_on: mail.enabled,
    cats: Object.entries(N.CATS).map(([id, label]) => ({ id, label, mode: p.modes[id], personal: p.personal.includes(id), fixed: id === 'account' })), digest: p.digest });
}));
app.put('/api/me/notify', wrap(async (req, res) => {
  const u = need(req), b = req.body || {}, mail = await N.mailSettings(), up = {};
  if (b.email !== undefined) { const e = str(b.email, 200); if (e && !N.validEmail(e)) fail(400, 'Your work email address doesn’t look right.'); up.email = e || null; }
  if (b.personal_email !== undefined && mail.allow_personal) { const e = str(b.personal_email, 200); if (e && !N.validEmail(e)) fail(400, 'Your personal email address doesn’t look right.'); up.personal_email = e || null; }
  const cur = N.prefsOf(u), modes = { ...cur.modes };
  if (b.modes && typeof b.modes === 'object') Object.keys(N.CATS).forEach(c => { if (c !== 'account' && ['app', 'email', 'off'].includes(b.modes[c])) modes[c] = b.modes[c]; });
  const personal = Array.isArray(b.personal) ? b.personal.filter(c => N.CATS[c]) : cur.personal;
  up.notify = JSON.stringify({ modes, personal, digest: b.digest !== undefined ? !!b.digest : cur.digest });
  await db('users').where({ id: u.id }).update(up);
  // A changed address gets a security notice at every address on file, the old one included.
  // (Adding a first address isn't a change worth a warning; replacing or removing one is.)
  if ((up.email !== undefined && u.email && (up.email || '') !== u.email) || (up.personal_email !== undefined && (up.personal_email || '') !== (u.personal_email || '') && (u.personal_email || u.email))) {
    const fresh = { ...u, ...up };
    const old = [u.email, u.personal_email].filter(Boolean).filter(e => ![fresh.email, fresh.personal_email].includes(e));
    await N.notify(u.id, { cat: 'account', kind: 'account.email', security: true, title: 'The email addresses on your PACT account were changed', body: 'If you didn’t change them, tell an administrator.', link: '#account/profile' });
    if (old.length && mail.enabled) N.sendMail(old, 'Email address changed', [cfg.fill(cfg.get('mail_greeting'), { name: NM.greet(u) }), 'This address was removed from your PACT account. If you didn’t do this, tell an administrator.'], '').catch(() => {});
  }
  await audit(req, null, 'notify.prefs', u.username);
  res.json({ ok: true });
}));
// Anyone who can read a document can follow it to hear when it's published or a memo changes it.
app.put('/api/docs/:id/follow', wrap(async (req, res) => {
  const { doc } = await ctxDoc(req, req.params.id);
  await db('follows').where({ doc_id: doc.id, user_id: req.user.id }).del();
  if (req.body.follow) await db('follows').insert({ doc_id: doc.id, user_id: req.user.id, created_at: now() });
  res.json({ following: !!req.body.follow });
}));

/* ----- password reset and welcome links ----- */
const forgotSeen = new Map();
app.post('/api/password/forgot', wrap(async (req, res) => {
  // Always the same answer, so the form can't be used to find out who has an account.
  const done = () => res.json({ ok: true });
  const who = str(req.body && req.body.who, 200).toLowerCase();
  if (!who) fail(400, 'Enter your username or email address.');
  const k = who + '|' + req.ip, last = forgotSeen.get(k) || 0;
  if (Date.now() - last < 60e3) return done();
  forgotSeen.set(k, Date.now());
  const mail = await N.mailSettings();
  const u = await db('users').where({ active: true }).andWhere(q => q.where('username', who).orWhereRaw('lower(email) = ?', [who]).orWhereRaw('lower(personal_email) = ?', [who])).first();
  if (!u || !mail.enabled) return done();
  const to = [u.email, mail.allow_personal ? u.personal_email : null].filter(Boolean);
  if (!to.length) return done();
  const token = await N.makeToken(u.id, 'reset', 1);
  try { await N.sendMail(to, 'Reset your password', [cfg.fill(cfg.get('mail_greeting'), { name: NM.greet(u) }), `Someone asked to reset the password for your PACT account (${u.username}).`,
    'Use the button below to choose a new password. The link works once and lasts 1 hour. If you didn’t ask for this, ignore this email; your password stays the same.'], `#reset-${token}`); }
  catch (e) { console.error('reset mail:', e.message); }
  req.user = u; await audit(req, null, 'password.forgot', u.username); req.user = null;
  done();
}));
app.get('/api/password/token', wrap(async (req, res) => {
  const t = await N.checkToken(String(req.query.t || ''));
  if (!t) fail(404, 'This link has expired or was already used.');
  res.json({ username: t.u.username, name: t.u.name, purpose: t.t.purpose });
}));
app.post('/api/password/reset', wrap(async (req, res) => {
  const t = await N.checkToken(String(req.body.token || ''));
  if (!t) fail(404, 'This link has expired or was already used. Ask for a new one.');
  const p = auth.passwordProblem(req.body.password); if (p) fail(400, p);
  await N.useToken(req.body.token);
  await db('users').where({ id: t.u.id }).update({ pass_hash: auth.hashPassword(req.body.password), must_change: false, failed_logins: 0 });
  await db('sessions').where({ user_id: t.u.id }).del();
  req.user = t.u;
  await audit(req, null, t.t.purpose === 'welcome' ? 'password.welcome' : 'password.reset', t.u.username);
  if (t.t.purpose === 'reset') await N.notify(t.u.id, { cat: 'account', kind: 'account.password', security: true, title: 'Your PACT password was reset', body: 'It was reset from a link sent to your email. If this wasn’t you, tell an administrator right away.', link: '#account' });
  await auth.startSession(res, t.u.id);
  res.json({ ok: true });
}));

/* ----- backups (site admins, RM-13) ----- */
const siteAdmin = (req, what) => { need(req); if (!req.user.is_admin) fail(403, `Only site admins can ${what}.`); };
app.get('/api/admin/backups', wrap(async (req, res) => {
  siteAdmin(req, 'see backups');
  res.json({ state: await B.getState(), backups: B.list(), dir: B.BACKUP_DIR, copy_dir: B.COPY_DIR || null, keep_days: B.KEEP_DAYS, hour: B.HOUR, after: !!B.AFTER,
    supported: !!B.sqliteFile(), off: process.env.BACKUP_OFF === '1' });
}));
app.post('/api/admin/backups', wrap(async (req, res) => {
  siteAdmin(req, 'make backups');
  let r;
  try { r = await B.run('by hand'); } catch (e) { fail(500, `The backup failed: ${e.message}`); }
  await audit(req, null, 'backup.run', r.name, { size: r.size, docs: r.docs, files: r.files, warning: r.warning || undefined });
  res.json(r);
}));
app.get('/api/admin/backups/:name', wrap(async (req, res) => {
  siteAdmin(req, 'download backups');
  const name = String(req.params.name);
  if (!B.NAME_RE.test(name) || !B.list().some(b => b.name === name)) fail(404, 'Backup not found.');
  await audit(req, null, 'backup.download', name);
  res.setHeader('Cache-Control', 'no-store');
  res.download(path.join(B.BACKUP_DIR, name), name);
}));

/* ----- mail server (site admins) ----- */
app.get('/api/admin/mail', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can set up email.');
  const m = await N.mailSettings();
  const failed = await db('notifications').where({ mailed: 'failed' }).orderBy('id', 'desc').first();
  res.json({ ...m, pass: undefined, has_pass: !!m.pass, guessed_url: await N.siteUrl(), last_error: failed ? { at: failed.created_at, error: failed.mail_error } : null });
}));
app.put('/api/admin/mail', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can set up email.');
  const b = req.body || {}, cur = (await N.getSetting('mail')) || {};
  const next = { enabled: !!b.enabled, host: str(b.host, 200), port: Math.min(65535, Math.max(1, parseInt(b.port, 10) || 587)), security: ['tls', 'starttls', 'none'].includes(b.security) ? b.security : 'starttls',
    user: str(b.user, 200), pass: b.pass ? String(b.pass).slice(0, 300) : b.clear_pass ? '' : cur.pass || '', from: str(b.from, 200), site_url: str(b.site_url, 300).replace(/\/+$/, ''), allow_personal: b.allow_personal !== false };
  if (next.enabled && !next.host) fail(400, 'Enter the mail server (host) to turn email on.');
  if (next.from && !/@/.test(next.from)) fail(400, 'The “from” address needs an email address in it.');
  if (next.site_url && !/^https?:\/\/[^\s]+$/.test(next.site_url)) fail(400, 'The PACT web address should start with https://');
  await N.putSetting('mail', next);
  await audit(req, null, 'mail.settings', next.host, { enabled: next.enabled, port: next.port, security: next.security, user: next.user, from: next.from, site_url: next.site_url, allow_personal: next.allow_personal, pass: b.pass ? 'changed' : undefined });
  res.json({ ok: true });
}));
app.post('/api/admin/mail/test', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins can set up email.');
  const to = str(req.body.to, 200) || req.user.email;
  if (!N.validEmail(to || '')) fail(400, 'Enter the address to send the test to.');
  try { await N.sendMail([to], 'Test email', [cfg.fill(cfg.get('mail_greeting'), { name: NM.greet(req.user) }), 'This is a test email from PACT. If you can read this, email is working.'], '#home'); }
  catch (e) { fail(502, `The test email didn’t go: ${e.message}`); }
  await audit(req, null, 'mail.test', to);
  res.json({ ok: true, to });
}));

/* ---------------- RM-43 settings, not code (server/cfg.js) ---------------- */
// Wording for the sign-in page (no account needed)
app.get('/api/site-text', wrap(async (req, res) => { await cfg.ready(); res.json(cfg.pick(cfg.PUBLIC)); }));
app.get('/api/admin/settings', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins change site settings.');
  await cfg.ready();
  res.json({ defs: cfg.DEFS.map(d => ({ ...d, value: cfg.get(d.key), changed: cfg.get(d.key) !== d.def })) });
}));
app.put('/api/admin/settings', wrap(async (req, res) => {
  need(req); if (!req.user.is_admin) fail(403, 'Only site admins change site settings.');
  let changed;
  try { changed = await cfg.save(req.body && req.body.changes); } catch (e) { fail(400, e.message); }
  if (Object.keys(changed).length) await audit(req, null, 'site.settings', 'settings', Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, v === null ? '(PACT’s default)' : v])));
  res.json({ ok: true, changed });
}));

/* ---------------- RM-21 people and access (server/people.js) ---------------- */
const H = { purgeDoc, nameHist, namesAt, createDoc, localDay, wrap, need, fail, str, isDate, now, audit, ctxDoc, getDoc, names, docLink, docLinkC, target, versionContent, docDates, addDays, addMonths, reviewsOf, today, cidOf, adminDepts, mustAdmin, setDeptRole, uid, B, memosOf, chainView, versionState, enumLabel };
H.pickHeaderDefault = pickDefault;
require('./dashboard')(app, H);
require('./people')(app, H);
require('./roles')(app, H);
require('./theme')(app, H);
VA.mount(app, H);
require('./acks').mount(app, H);
require('./union').mount(app, H);
require('./doctypes').mount(app, H);
require('./agreements').mount(app, H);
require('./records').mount(app, H);
require('./export').mount(app, H);
require('./releases').mount(app, H);
require('./transfers').mount(app, H);
require('./registration').mount(app, H);
require('./starter').mount(app, H);
require('./depts').mount(app, H);
require('./xrefs').mount(app, H);
require('./glossary').mount(app, H);
require('./practice').mount(app, H);
require('./help').mount(app, H);
require('./agrversions').mount(app, H);
require('./agramend').mount(app, H);

/* ---------------- errors, static files ---------------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err && Array.isArray(err.fields) && err.status) return res.status(err.status).json({ error: err.message, fields: err.fields }); // a form with fields to fix
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That document is too large to save.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});
// Paged.js lays out real printed pages (RM-15/16). Served from PACT itself, never an outside site.
app.get('/vendor/paged.js', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=86400'); res.sendFile(path.join(__dirname, '..', 'node_modules', 'pagedjs', 'dist', 'paged.js')); });
// RM-39.2: the PDF reader and OCR run in the browser, from PACT itself (no outside sites)
const nm = p => path.join(__dirname, '..', 'node_modules', p);
app.use('/vendor/pdfjs', express.static(nm('pdfjs-dist/build'), { maxAge: '7d' }));
app.use('/vendor/tesseract', express.static(nm('tesseract.js/dist'), { maxAge: '7d' }));
// the engine version that tesseract.js itself asks for, wherever npm put it
const coreDir = path.dirname(require.resolve('tesseract.js-core/package.json', { paths: [nm('tesseract.js')] }));
app.use('/vendor/tesseract-core', express.static(coreDir, { maxAge: '7d' }));
app.use('/vendor/tessdata', express.static(nm('@tesseract.js-data/eng/4.0.0_best_int'), { maxAge: '30d' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: 0 }));

if (require.main === module) {
  migrate().then(() => { app.listen(PORT, () => console.log(`PACT listening on port ${PORT}`)); N.startScheduler(); setTimeout(purgeOld, 60e3); setInterval(purgeOld, 6 * 3600e3); setInterval(() => H.practiceTick().catch(e => console.error('practice:', e.message)), 6 * 3600e3); setTimeout(() => peopleTick().catch(e => console.error('people:', e.message)), 75e3); setInterval(() => peopleTick().catch(e => console.error('people:', e.message)), 5 * 60e3);
    setTimeout(() => B.tick(N).catch(e => console.error('backup:', e.message)), 90e3); setInterval(() => B.tick(N).catch(e => console.error('backup:', e.message)), 5 * 60e3); })
    .catch(e => { console.error(e); process.exit(1); });
}
// RM-21 scheduled work: delegation start and end notices; expert reviews coming due.
async function peopleTick() { await H.delegationTick(); await H.shareTick(); if (H.expertTick) await H.expertTick(); if (H.ackTick) await H.ackTick(); if (H.transferTick) await H.transferTick(); if (H.registrationTick) await H.registrationTick(); }
module.exports = { app, migrate, purgeOld, peopleTick, H };
