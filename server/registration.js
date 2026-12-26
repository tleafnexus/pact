'use strict';
// RM-49.8 Registration through Countersign. PACT builds to Countersign's connection standard,
// version 1: https://github.com/tleafnexus/countersign/blob/main/docs/connection-standard.md
// (the official copy; PACT keeps none of its own).
//  - A key is checked offline, following the standard's nine steps exactly. The signature covers the
//    text "PACT1.<payload>" as it appears in the key; the JSON is never rebuilt.
//  - Registering is asked for, never required: a missing, damaged or rejected key never blocks
//    sign-in, hides anything or stops a feature, and registering a free copy unlocks nothing.
//  - Online registration and updates: PACT's server sends HTTPS POSTs only to Countersign, and only
//    when a site admin registers, presses "Check for an updated key", or turns on the daily check
//    (off by default). The pickup code stays private: it's never shown or logged.
//  - Term licenses: an "expires" date is recognized and an expired key is shown as expired. The
//    renewal notice, grace period and read-only mode come with the first paid edition.
const crypto = require('crypto');
const N = require('./notify');

const PRODUCT = 'pact';
const PREFIX = 'PACT1';
const SITE = 'https://countersign.steadlinesystems.com';
const PAGE = `${SITE}/pact`;
const STANDARD = 'https://github.com/tleafnexus/countersign/blob/main/docs/connection-standard.md';
// Countersign's public signing keys for PACT, by kid. k1 signs; k2 is the spare. A list, never one value.
const PUBLIC_KEYS = Object.freeze({ k1: 'D3jvM8qIjpwbg0im93dciqTExZhD7ek1qC9lAEFiNAA', k2: 'gUffGQA5RyMa7r13o1alx8EXhQFmlAV8zXye45MlXgM' });
const REQUIRED = ['v', 'product', 'kid', 'id', 'entity', 'contact', 'kind', 'issued'];
const MESSAGES = {
  damaged: 'This key isn’t valid. Copy the whole key and try again.',
  product: 'This key is for a different program.',
  version: 'This version can’t read the key. Updating PACT may help.',
};
const RANK = { registered: 1, supporter: 2, lifetime: 3 };

const B64URL = /^[A-Za-z0-9_-]+$/;
const fromB64url = s => (B64URL.test(s) ? Buffer.from(s, 'base64url') : null);
const SPKI = Buffer.from('302a300506032b6570032100', 'hex'); // Ed25519 public key, DER prefix
const pubKey = raw => { const b = fromB64url(raw); return b && b.length === 32 ? crypto.createPublicKey({ key: Buffer.concat([SPKI, b]), format: 'der', type: 'spki' }) : null; };
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// The standard's nine steps. Returns { ok: true, key, payload, expired } or { ok: false, reason, message }.
function check(input, opts = {}) {
  const keys = opts.keys || PUBLIC_KEYS, today = opts.today || localToday();
  const bad = reason => ({ ok: false, reason, message: MESSAGES[reason] });
  // 1. remove all spaces and line breaks
  const key = String(input == null ? '' : input).replace(/\s+/g, '');
  // 2. nothing over 4,096 characters
  if (!key || key.length > 4096) return bad('damaged');
  // 3. exactly three parts, the first this program's prefix
  const parts = key.split('.');
  if (parts.length !== 3) return bad('damaged');
  if (parts[0] !== PREFIX) return /^[A-Z][A-Z0-9]*\d+$/.test(parts[0]) ? bad('product') : bad('damaged');
  // 4. decode the payload and read the JSON
  const raw = fromB64url(parts[1]); if (!raw) return bad('damaged');
  let p; try { p = JSON.parse(raw.toString('utf8')); } catch (e) { return bad('damaged'); }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return bad('damaged');
  // 5. v is 1 and product is this program
  if (p.v !== 1) return bad('version');
  if (p.product !== PRODUCT) return bad('product');
  // 6. the public key named by kid, from the built-in list
  if (typeof p.kid !== 'string' || !Object.prototype.hasOwnProperty.call(keys, p.kid)) return bad('version');
  const pk = pubKey(keys[p.kid]); if (!pk) return bad('version');
  // 7. the signature, over the first two parts exactly as received
  const sig = fromB64url(parts[2]); if (!sig || sig.length !== 64) return bad('damaged');
  let good = false; try { good = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), pk, sig); } catch (e) { good = false; }
  if (!good) return bad('damaged');
  // 8. every required field present (others are ignored)
  for (const f of REQUIRED) if (p[f] === undefined || p[f] === null || p[f] === '') return bad('damaged');
  // 9. an end date is good through the end of that day, on this server
  const expired = typeof p.expires === 'string' && p.expires < today;
  return { ok: true, key, payload: p, expired };
}
// What a site admin sees about a valid key
const describe = c => c && c.ok ? { id: c.payload.id, entity: c.payload.entity, contact: c.payload.contact, kind: c.payload.kind, issued: c.payload.issued, expires: c.payload.expires || null, expired: c.expired } : null;
// May an updated key from Countersign replace the installed one? (the standard's four conditions)
function mayUpdate(cur, next) {
  if (!next.ok) return false;
  if (!cur || !cur.ok) return false;
  const a = cur.payload, b = next.payload;
  if (b.product !== a.product || b.id !== a.id) return false;
  if (a.kind === 'lifetime' && b.kind !== 'lifetime') return false;
  if (a.kind === 'supporter' && b.kind === 'registered') return false;
  if (b.expires && !a.expires) return false;
  if (a.expires && b.expires && b.expires < a.expires) return false;
  return true;
}

function mount(app, H) {
  const { wrap, need, fail, str, audit } = H;
  const siteAdmin = req => { need(req); if (!req.user.is_admin) fail(403, 'Only site admins can change the registration.'); };
  const BASE = process.env.PACT_COUNTERSIGN_URL || SITE; // tests point this at a stand-in; real sites never set it
  const load = async () => (await N.getSetting('registration')) || {};
  const save = v => N.putSetting('registration', v);
  const current = async () => { const r = await load(); return r.key ? check(r.key) : null; };

  // Talk to Countersign: HTTPS POST with JSON, 10 seconds at most. Never throws.
  async function post(path, body) {
    try {
      const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      let j = {}; try { j = await r.json(); } catch (e) { j = {}; }
      return { status: r.status, body: j, retry: Number(r.headers.get('retry-after')) || null };
    } catch (e) { return { status: 0, body: {} }; }
  }
  const unreachable = () => `Countersign can’t be reached right now. You can register at ${PAGE} and paste the key here instead.`;
  function failed(r) {
    if (!r.status || r.status >= 500) fail(503, unreachable());
    if (r.status === 429) fail(429, `Countersign is busy. Try again${r.retry ? ` in ${r.retry} seconds` : ' in a little while'}.`);
    if (r.status === 404) fail(404, 'Countersign didn’t find that registration or key. The key PACT has stays installed.');
    if (r.status === 400) { const e = new Error(r.body.error || 'Countersign needs something fixed in the form.'); e.status = 400; e.fields = Array.isArray(r.body.fields) ? r.body.fields : []; throw e; }
    fail(502, r.body.error || `Countersign answered ${r.status}.`);
  }

  async function install(c, req, how) {
    const r = await load();
    const next = { ...r, prev_key: r.key || r.prev_key || null, key: c.key, installed_at: new Date().toISOString(), installed_by: req ? req.user.name : 'PACT (update from Countersign)' };
    await save(next);
    if (req) await audit(req, null, 'site.registration', how, { id: c.payload.id, entity: c.payload.entity, kind: c.payload.kind });
  }
  async function summary() {
    const r = await load(), c = r.key ? check(r.key) : null;
    return { registered: describe(c), installed_at: r.installed_at || null, has_prev: !!r.prev_key, daily: !!r.daily, pending: !!(await N.getSetting('registration_pickup')),
      checked_at: r.checked_at || null, page: PAGE, standard: STANDARD, site: SITE };
  }
  // The reminder on site admins' dashboard: only while unregistered, dismissed for 90 days at a time
  async function reminder() {
    const r = await load(); if (r.key && check(r.key).ok) return null;
    if (r.dismissed_until && r.dismissed_until > localToday()) return null;
    return { page: PAGE };
  }
  H.registration = { summary, reminder, check };

  app.get('/api/admin/registration', wrap(async (req, res) => { siteAdmin(req); res.json(await summary()); }));

  // (a) paste and check
  app.post('/api/admin/registration/key', wrap(async (req, res) => {
    siteAdmin(req);
    const c = check(req.body && req.body.key);
    if (!c.ok) fail(400, c.message); // a key that isn't valid never replaces the installed one
    await install(c, req, 'pasted');
    res.json({ ok: true, registered: describe(c) });
  }));
  app.post('/api/admin/registration/undo', wrap(async (req, res) => {
    siteAdmin(req);
    const r = await load(); if (!r.prev_key) fail(409, 'There’s no earlier key to go back to.');
    const c = check(r.prev_key); if (!c.ok) fail(409, 'The earlier key isn’t valid any more.');
    await save({ ...r, key: r.prev_key, prev_key: r.key || null, installed_at: new Date().toISOString(), installed_by: req.user.name });
    await audit(req, null, 'site.registration', 'went back to the earlier key', { id: c.payload.id });
    res.json({ ok: true, registered: describe(c) });
  }));
  app.delete('/api/admin/registration', wrap(async (req, res) => {
    siteAdmin(req);
    const r = await load(); if (!r.key) return res.json({ ok: true });
    await save({ ...r, prev_key: r.key, key: null });
    await audit(req, null, 'site.registration', 'removed the key');
    res.json({ ok: true });
  }));
  app.put('/api/admin/registration/settings', wrap(async (req, res) => {
    siteAdmin(req);
    const r = await load();
    if (req.body.daily !== undefined) r.daily = !!req.body.daily;
    await save(r);
    await audit(req, null, 'site.registration', r.daily ? 'daily check for an updated key on' : 'daily check for an updated key off');
    res.json({ ok: true });
  }));
  app.post('/api/admin/registration/dismiss', wrap(async (req, res) => {
    siteAdmin(req);
    const r = await load(), d = new Date(); d.setDate(d.getDate() + 90);
    r.dismissed_until = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    await save(r); res.json({ ok: true, until: r.dismissed_until });
  }));

  // (c) online registration: the form goes to Countersign with a private pickup code
  app.post('/api/admin/registration/register', wrap(async (req, res) => {
    siteAdmin(req);
    const b = req.body || {};
    const form = { product: PRODUCT, entity: str(b.entity, 200), contact: str(b.contact, 200), email: str(b.email, 200), role: str(b.role, 200), employer_type: ['public', 'private', 'nonprofit'].includes(b.employer_type) ? b.employer_type : '', use_case: str(b.use_case, 1000) };
    const missing = ['entity', 'contact', 'email'].filter(k => !form[k]);
    if (missing.length) { const e = new Error('Fill in the organization, the contact’s name and their email.'); e.status = 400; e.fields = missing; throw e; }
    if (b.news === true) form.news = true;
    const code = crypto.randomBytes(32).toString('base64url');
    const r = await post('/api/v1/registrations', { ...form, pickup_code: code });
    if (r.status !== 202 && r.status !== 200) failed(r);
    await N.putSetting('registration_pickup', { code, started: new Date().toISOString(), last: null });
    await audit(req, null, 'site.registration', 'registration sent to Countersign', { entity: form.entity }); // never the code
    res.json({ ok: true, email: form.email });
  }));
  // Ask for the key: the page asks every 10 seconds while it's open; the server asks hourly for 72 hours
  async function pickup(req) {
    const P = await N.getSetting('registration_pickup'); if (!P) return { status: 'none' };
    if (Date.now() - Date.parse(P.started) > 72 * 3600e3 + 7 * 864e5) { await N.putSetting('registration_pickup', null); return { status: 'expired' }; }
    const r = await post('/api/v1/registrations/pickup', { pickup_code: P.code });
    await N.putSetting('registration_pickup', { ...P, last: new Date().toISOString() });
    if (r.status === 200 && r.body.status === 'pending') return { status: 'pending' };
    if (r.status === 200 && r.body.status === 'ready') {
      const c = check(r.body.key);
      if (!c.ok) return { status: 'invalid', message: c.message };
      await install(c, req, 'registered online');
      await N.putSetting('registration_pickup', null); // the code goes once the key is in
      return { status: 'installed', registered: describe(c) };
    }
    if (r.status === 404) { await N.putSetting('registration_pickup', null); return { status: 'not_found' }; }
    return { status: 'unreachable' };
  }
  app.post('/api/admin/registration/pickup', wrap(async (req, res) => { siteAdmin(req); res.json(await pickup(req)); }));
  app.delete('/api/admin/registration/pickup', wrap(async (req, res) => { siteAdmin(req); await N.putSetting('registration_pickup', null); res.json({ ok: true }); }));

  // Check for an updated key: only the installed key is sent
  async function update(req) {
    const r = await load(), cur = r.key ? check(r.key) : null;
    if (!cur || !cur.ok) return { status: 'no_key' };
    const a = await post('/api/v1/keys/latest', { key: r.key });
    await save({ ...(await load()), checked_at: new Date().toISOString() });
    if (a.status === 200 && a.body.status === 'current') return { status: 'current' };
    if (a.status === 200 && a.body.status === 'updated') {
      const c = check(a.body.key);
      if (!mayUpdate(cur, c)) return { status: 'refused' };
      await install(c, req, 'updated from Countersign');
      return { status: 'updated', registered: describe(c) };
    }
    if (a.status === 404) return { status: 'not_found' };
    if (a.status === 429) return { status: 'busy', retry: a.retry };
    return { status: 'unreachable' };
  }
  app.post('/api/admin/registration/check', wrap(async (req, res) => { siteAdmin(req); res.json(await update(req)); }));

  // Hourly: a pending registration; daily, if turned on: an updated key. Never interrupts PACT.
  H.registrationTick = async () => {
    try {
      const P = await N.getSetting('registration_pickup');
      if (P && (!P.last || Date.now() - Date.parse(P.last) > 3600e3)) await pickup(null);
      const r = await load();
      if (r.daily && r.key) await N.once(`reg-daily:${localToday()}`, async () => { await update(null); });
    } catch (e) { /* registration never interrupts PACT */ }
  };
}

module.exports = { mount, check, describe, mayUpdate, PUBLIC_KEYS, PREFIX, PRODUCT, PAGE, STANDARD };
