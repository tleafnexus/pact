'use strict';
// Notifications: the in-app bell, and email through SMTP as a copy.
//
// Every notice is a row in `notifications`, so the bell is the reliable channel; county mail
// filters may hold mail from outside senders. Emails say only what happened and link back to
// PACT: no document text, reasons or notes, so department-only content never lands in an inbox
// (personal addresses included). The full notice is in the bell after signing in.
//
// Each person chooses per kind (CATS): in PACT only, email too, or off; and optionally one
// daily email (digest) instead of one per notice. Account-security notices always go to every
// address on file and can't be turned off.
const crypto = require('crypto');
const { db } = require('./db');
const cfg = require('./cfg');
const NM = require('./names');
const { today, makeCtx, docAccess, roleMap } = require('./access');

let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { /* email off until installed */ }

const CATS = {
  reviews: 'Reviews assigned to you, and reports sent to you',
  suggestions: 'Suggested changes and decisions on them',
  drafts: 'Drafts and change drafts sent for approval, sent back, or published; full reviews coming due',
  memos: 'Memos: new memos, yearly reviews, expiry',
  access: 'Read access and changes to your roles',
  following: 'Documents you follow',
  acks: 'Changes you’re asked to confirm you’ve read',
  account: 'Your account (password changes, sign-in problems)',
  admin: 'Site administration: backup problems (site admins only)',
};
const DEFAULT_MODE = 'email';
const now = () => new Date().toISOString();
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

/* ---------------- settings ---------------- */
async function getSetting(key) {
  const r = await db('settings').where({ key }).first();
  try { return r && r.value ? JSON.parse(r.value) : null; } catch (e) { return null; }
}
async function putSetting(key, value) {
  const row = { key, value: JSON.stringify(value), updated_at: now() };
  if (await db('settings').where({ key }).first()) await db('settings').where({ key }).update(row);
  else await db('settings').insert(row);
}
// Mail server settings live in the app so moving from an interim provider to the county relay
// is a settings change. SMTP_PASS in the environment, if set, is used instead of a stored password.
async function mailSettings() {
  const m = (await getSetting('mail')) || {};
  return {
    enabled: !!m.enabled, host: m.host || '', port: Number(m.port) || 587, security: m.security || 'starttls',
    user: m.user || '', pass: process.env.SMTP_PASS || m.pass || '', from: m.from || '', site_url: (m.site_url || process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
    allow_personal: m.allow_personal !== false, pass_from_env: !!process.env.SMTP_PASS,
  };
}
let seenOrigin = '';
const noteOrigin = req => { if (!seenOrigin && req.get('host')) seenOrigin = `${req.protocol}://${req.get('host')}`; };
async function siteUrl() { const m = await mailSettings(); return m.site_url || seenOrigin || ''; }

let testTransport = null; // tests swap in a fake transport
function setTestTransport(t) { testTransport = t; }
async function transport() {
  if (testTransport) return testTransport;
  const m = await mailSettings();
  if (!nodemailer) throw new Error('Email isn’t installed on this server (nodemailer missing).');
  if (!m.host) throw new Error('The mail server isn’t set up.');
  return nodemailer.createTransport({
    host: m.host, port: m.port, secure: m.security === 'tls', requireTLS: m.security === 'starttls', ignoreTLS: m.security === 'none',
    auth: m.user ? { user: m.user, pass: m.pass } : undefined, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
}
const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function sendMail(to, subject, lines, link) {
  const m = await mailSettings();
  const url = link ? (await siteUrl()) + '/' + link : '';
  await cfg.ready();
  const foot = cfg.fill(cfg.get('mail_footer'), { org: cfg.get('org_name') }), button = cfg.get('mail_button');
  // the button takes the site theme's main-button color (RM-49.2)
  let btn = '#111111', onBtn = '#ffffff';
  try { const th = require('./theme'), c = await th.colors(); btn = c.acc; onBtn = c.onacc; } catch (e) { /* keep the plain button */ }
  const text = [...lines, url ? `\n${button}: ${url}` : '', '\n--\n' + foot].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1d1d">${lines.map(l => `<p style="margin:0 0 10px">${escH(l)}</p>`).join('')}`
    + (url ? `<p style="margin:16px 0"><a href="${escH(url)}" style="background:${btn};color:${onBtn};padding:8px 14px;border-radius:6px;text-decoration:none">${escH(button)}</a></p>` : '')
    + `<p style="margin-top:24px;font-size:12px;color:#666">${escH(foot)}</p></div>`;
  const t = await transport();
  await t.sendMail({ from: m.from || m.user, to, subject: `${cfg.get('mail_subject_prefix')}${subject}`, text, html });
}

/* ---------------- preferences ---------------- */
function prefsOf(u) {
  let p = {};
  try { p = JSON.parse(u.notify || '{}') || {}; } catch (e) { p = {}; }
  const modes = {};
  Object.keys(CATS).forEach(c => { modes[c] = ['app', 'email', 'off'].includes((p.modes || {})[c]) ? p.modes[c] : DEFAULT_MODE; });
  modes.account = 'email';
  return { modes, personal: Array.isArray(p.personal) ? p.personal.filter(c => CATS[c]) : [], digest: !!p.digest };
}
const validEmail = v => typeof v === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(v.trim()) && v.length <= 200;

/* ---------------- notify ---------------- */
// opts: { cat, kind, title, body, link, doc_id, actor, security }
// title: one line, safe for email (document title and section numbers only).
// body: more detail shown only in the bell (may include notes and reasons).
async function notify(userIds, opts) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).map(Number).filter(Boolean))].filter(id => id !== opts.actor || opts.security);
  if (!ids.length) return;
  // RM-43: the site's own wording for this kind of notice, if it set one
  await cfg.ready();
  let title = opts.title;
  if (opts.kind) {
    const doc = opts.doc_id ? await db('docs').join('departments', 'departments.id', 'docs.dept_id').where('docs.id', opts.doc_id).first('docs.title', 'departments.code').catch(() => null) : null;
    title = cfg.noticeTitle(opts.kind, { default: opts.title, doc: doc ? doc.title : '', dept: doc ? doc.code : '' });
  }
  // RM-48: notices about a practice document say so, and only reach people who can see it
  if (opts.doc_id) {
    const d = await db('docs').where({ id: opts.doc_id }).first().catch(() => null);
    const PM = d ? await require('./practice').practiceMap() : null;
    if (d && PM.has(d.dept_id)) {
      title = `Practice: ${title}`;
      const keep = [];
      for (const id of ids) { const u = await db('users').where({ id }).first(); if (u && docAccess(await makeCtx(u), d).any) keep.push(id); }
      ids.length = 0; ids.push(...keep);
      if (!ids.length) return;
    }
  }
  opts = { ...opts, title };
  const users = await db('users').whereIn('id', ids).select('id', 'notify', 'email', 'personal_email', 'active');
  const mail = await mailSettings();
  const rows = [];
  for (const u of users) {
    if (!u.active && !opts.security) continue;
    const p = prefsOf(u), mode = opts.security ? 'email' : p.modes[opts.cat];
    if (mode === 'off') continue;
    const hasAddr = !!u.email || (mail.allow_personal && !!u.personal_email && (opts.security || p.personal.includes(opts.cat)));
    const mailed = mail.enabled && mode === 'email' && hasAddr ? (p.digest && !opts.security ? 'digest' : 'pending') : 'no';
    rows.push({ user_id: u.id, cat: opts.cat, kind: opts.kind, title: String(opts.title).slice(0, 500), body: opts.body ? String(opts.body).slice(0, 4000) : null,
      link: opts.link || null, doc_id: opts.doc_id || null, created_at: now(), mailed, security: !!opts.security, mail_tries: 0 });
  }
  if (rows.length) await db('notifications').insert(rows);
  if (rows.some(r => r.mailed === 'pending')) setImmediate(() => flushMail().catch(e => console.error('mail:', e.message)));
}
// Addresses for one notice: the work address, plus the personal one where the person chose it
// for this kind (and the site allows it). Security notices go to every address on file.
async function addressesFor(u, cat, security) {
  const mail = await mailSettings(), p = prefsOf(u), out = [];
  if (u.email) out.push(u.email);
  if (u.personal_email && mail.allow_personal && (security || p.personal.includes(cat))) out.push(u.personal_email);
  return [...new Set(out)];
}
let flushing = false;
async function flushMail() {
  if (flushing) return; flushing = true;
  try {
    const mail = await mailSettings();
    if (!mail.enabled) return;
    const rows = await db('notifications').where({ mailed: 'pending' }).andWhere('mail_tries', '<', 4).orderBy('id').limit(50);
    for (const n of rows) {
      const u = await db('users').where({ id: n.user_id }).first();
      const to = u ? await addressesFor(u, n.cat, !!n.security) : [];
      if (!to.length) { await db('notifications').where({ id: n.id }).update({ mailed: 'no' }); continue; }
      try {
        await sendMail(to, n.title, [cfg.fill(cfg.get('mail_greeting'), { name: NM.greet(u) }), n.title + (/[.!?]$/.test(n.title) ? '' : '.')], n.link);
        await db('notifications').where({ id: n.id }).update({ mailed: 'sent', mailed_at: now() });
      } catch (e) {
        const tries = n.mail_tries + 1;
        await db('notifications').where({ id: n.id }).update({ mail_tries: tries, mailed: tries >= 4 ? 'failed' : 'pending', mail_error: String(e.message).slice(0, 300) });
      }
    }
  } finally { flushing = false; }
}
// One email a day with everything new, for people who chose a daily email. Sent once a day
// from DIGEST_HOUR (local time, default 7).
async function sendDigests(d = new Date()) {
  const mail = await mailSettings();
  if (!mail.enabled || d.getHours() < Number(process.env.DIGEST_HOUR || 7)) return;
  const rows = await db('notifications').where({ mailed: 'digest' }).orderBy('id');
  const by = {};
  rows.forEach(r => { (by[r.user_id] = by[r.user_id] || []).push(r); });
  for (const [userId, list] of Object.entries(by)) {
    const u = await db('users').where({ id: Number(userId) }).first();
    const unread = u ? list.filter(r => !r.read_at) : [];
    const cats = [...new Set(unread.map(r => r.cat))];
    const to = u ? [...new Set((await Promise.all(cats.map(c => addressesFor(u, c, false)))).flat())] : [];
    if (unread.length && to.length) {
      try {
        await sendMail(to, `${unread.length} new notice${unread.length > 1 ? 's' : ''}`, [cfg.fill(cfg.get('mail_greeting'), { name: NM.greet(u) }), cfg.get('digest_intro'), ...unread.slice(0, 40).map(r => '• ' + r.title), unread.length > 40 ? `…and ${unread.length - 40} more.` : ''].filter(Boolean), '#notifications');
      } catch (e) { console.error('digest:', e.message); continue; }
    }
    await db('notifications').whereIn('id', list.map(r => r.id)).update({ mailed: unread.length && to.length ? 'sent' : 'no', mailed_at: now() });
  }
}

/* ---------------- who to tell ---------------- */
// Who decides read-access requests besides People and access: the department's setting.
const GRANT_PERM = { editor: 'edit', approver: 'approve', admin: 'people' };
// Active people in a department who hold a permission there (RM-23), through their own roles or a
// group's. without: leave out those who also hold this one (for "back to the editors" notices).
async function deptMembers(deptId, perm, without) {
  const R = await roleMap();
  const per = new Map();
  const add = (uid, roleId) => { const r = R.get(roleId); if (r) { const s = per.get(uid) || new Set(); r.set.forEach(x => s.add(x)); per.set(uid, s); } };
  // RM-48.4: a practice department mirroring a real one counts that department's roles too
  const pm = (await require('./practice').practiceMap()).get(Number(deptId)), from = pm && pm.practice_of ? [deptId, pm.practice_of] : [deptId];
  (await db('member_roles').whereIn('dept_id', from)).forEach(m => add(m.user_id, m.role_id));
  const gr = await db('group_roles').whereIn('dept_id', from);
  if (gr.length) (await db('group_members').whereIn('group_id', gr.map(g => g.group_id))).forEach(m => gr.filter(g => g.group_id === m.group_id).forEach(g => add(m.user_id, g.role_id)));
  const ids = [...per].filter(([, s]) => s.has(perm) && !(without && s.has(without))).map(([id]) => id);
  if (!ids.length) return [];
  return (await db('users').whereIn('id', ids).where({ active: true }).select('id')).map(r => r.id);
}
// Everyone who holds a permission on one document (RM-21, RM-23): the department's people, people
// and groups with a role on the document, and, for approve, anyone delegated to approve it.
async function docMembers(doc, perm, without) {
  const { live, running, covers, isMember } = require('./access');
  const R = await roleMap();
  const ids = new Set(await deptMembers(doc.dept_id, perm, without));
  const rows = (await db('doc_people').where({ doc_id: doc.id, role: 'role' })).filter(r => live(r) && R.get(r.role_id) && R.get(r.role_id).set.has(perm) && !(without && R.get(r.role_id).set.has(without)));
  rows.filter(r => r.user_id).forEach(r => ids.add(r.user_id));
  const gids = rows.filter(r => r.group_id).map(r => r.group_id);
  if (gids.length) (await db('group_members').whereIn('group_id', gids).select('user_id')).forEach(r => ids.add(r.user_id));
  if (perm === 'approve') {
    const ds = (await db('delegations').whereNull('ended_at')).filter(d => running(d) && covers(d, doc) && ids.has(d.approver_id));
    for (const d of ds) { const c = await makeCtx(await db('users').where({ id: d.delegate_id }).first(), { noDelegation: true }); if (isMember(c, doc.dept_id)) ids.add(d.delegate_id); }
  }
  if (!ids.size) return [];
  return (await db('users').whereIn('id', [...ids]).where({ active: true }).select('id')).map(r => r.id);
}
// People following a document who can still read it.
async function followersOf(doc) {
  const ids = (await db('follows').where({ doc_id: doc.id }).select('user_id')).map(r => r.user_id);
  const out = [];
  for (const id of ids) {
    const u = await db('users').where({ id, active: true }).first();
    if (u && docAccess(await makeCtx(u), doc).any) out.push(id);
  }
  return out;
}
// Approvers who decide read-access requests for a department; site admins if there are none.
async function deciders(deptId) {
  const d = await db('departments').where({ id: deptId }).first();
  const ids = [...new Set([...(await deptMembers(deptId, 'people')), ...(await deptMembers(deptId, GRANT_PERM[(d && d.grant_role) || 'approver']))])];
  return ids.length ? ids : (await db('users').where({ is_admin: true, active: true }).select('id')).map(r => r.id);
}

/* ---------------- one-time links (welcome, password reset) ---------------- */
async function makeToken(userId, purpose, hours) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db('tokens').where({ user_id: userId, purpose }).whereNull('used_at').update({ used_at: now() }); // only the newest link works
  await db('tokens').insert({ id: sha(token), user_id: userId, purpose, expires_at: Date.now() + hours * 36e5, created_at: now() });
  return token;
}
async function checkToken(token) {
  if (typeof token !== 'string' || token.length < 20) return null;
  const t = await db('tokens').where({ id: sha(token) }).first();
  if (!t || t.used_at || t.expires_at < Date.now()) return null;
  const u = await db('users').where({ id: t.user_id, active: true }).first();
  return u ? { t, u } : null;
}
const useToken = token => db('tokens').where({ id: sha(token) }).update({ used_at: now() });

/* ---------------- scheduled reminders ----------------
   Runs every few minutes. Each reminder is sent once: its key is kept in sent_keys. */
async function once(key, fn) {
  if (await db('sent_keys').where({ key }).first()) return;
  await db('sent_keys').insert({ key, at: now() });
  await fn();
}
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const addMonths = (d, n) => { const t = new Date(d + 'T12:00:00Z'); const day = t.getUTCDate(); t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + n); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(day, last)); return t.toISOString().slice(0, 10); };
async function reminders() {
  await cfg.ready();
  const t = today();
  // Reviews due in 2 days, and overdue.
  const asg = await db('assignments').join('docs', 'docs.id', 'assignments.doc_id').where('assignments.status', 'open').whereNotNull('assignments.due_on').whereNull('docs.deleted_at')
    .select('assignments.*', 'docs.title');
  for (const a of asg) {
    if (a.due_on >= t && a.due_on <= addDays(t, cfg.get('review_soon_days'))) await once(`rev-soon:${a.id}:${a.due_on}`, () => notify(a.reviewer_id, { cat: 'reviews', kind: 'review.due', title: `Your review of “${a.title}” is due ${a.due_on === t ? 'today' : a.due_on}`, link: `#doc-${a.doc_id}${a.change_id ? '-c' + a.change_id : ''}-report`, doc_id: a.doc_id }));
    if (a.due_on < t) await once(`rev-late:${a.id}:${a.due_on}`, () => notify(a.reviewer_id, { cat: 'reviews', kind: 'review.overdue', title: `Your review of “${a.title}” was due ${a.due_on} and hasn’t been sent`, link: `#doc-${a.doc_id}${a.change_id ? '-c' + a.change_id : ''}-report`, doc_id: a.doc_id }));
  }
  // Memos: yearly review due, expiring within 7 days, expired and waiting for confirmation.
  const memos = await db('memos').join('docs', 'docs.id', 'memos.doc_id').whereNull('docs.deleted_at').whereNull('docs.archived_at').select('memos.id', 'memos.data', 'memos.doc_id', 'docs.title', 'docs.dept_id');
  for (const r of memos) {
    let m; try { m = JSON.parse(r.data); } catch (e) { continue; }
    if (m.state) continue;
    const who = () => docMembers({ id: r.doc_id, dept_id: r.dept_id }, 'memo_decide');
    const base = { cat: 'memos', link: `#doc-${r.doc_id}`, doc_id: r.doc_id };
    if (m.review && m.review <= t) await once(`memo-rev:${r.id}:${m.review}`, async () => notify(await who(), { ...base, kind: 'memo.review', title: `Memo ${m.no} on “${r.title}” is due for its yearly review: adopt, extend or rescind it` }));
    if (m.expires && m.expires >= t && m.expires <= addDays(t, cfg.get('memo_expiring_days'))) await once(`memo-exp:${r.id}:${m.expires}`, async () => notify(await who(), { ...base, kind: 'memo.expiring', title: `Memo ${m.no} on “${r.title}” expires ${m.expires}` }));
    if (m.expires && m.expires < t) await once(`memo-gone:${r.id}:${m.expires}`, async () => notify(await who(), { ...base, kind: 'memo.expired', title: `Memo ${m.no} on “${r.title}” has expired: confirm it so it can be cleared` }));
  }
  // Read access ending within 14 days.
  const grants = await db('grants').join('departments', 'departments.id', 'grants.dept_id').where('grants.revoked', false)
    .andWhere('grants.expires_on', '>=', t).andWhere('grants.expires_on', '<=', addDays(t, cfg.get('grant_expiring_days'))).select('grants.*', 'departments.code');
  for (const g of grants) await once(`grant-exp:${g.id}:${g.expires_on}`, () => notify(g.user_id, { cat: 'access', kind: 'access.expiring', title: `Your read access to ${g.code} documents ends ${g.expires_on}`, body: 'Ask for read access again from the Documents page if you still need it.', link: '#home' }));
  // Review cycle (RM-11.5): tell approvers 30 days before a full review is due, and when it's overdue.
  const docs = await db('docs').where('review_months', '>', 0).whereNotNull('published_version').whereNull('deleted_at').whereNull('archived_at').select('id', 'title', 'dept_id', 'review_months', 'published_version');
  for (const d of docs) {
    const rows = await db('doc_versions').where({ doc_id: d.id }).andWhere('version', '<=', d.published_version).orderBy('version', 'desc').select('version', 'change_no', 'effective_on', 'published_at');
    const start = rows.find(r => r.change_no === 0) || rows[rows.length - 1];
    if (!start) continue;
    const due = addMonths(start.effective_on || String(start.published_at).slice(0, 10), d.review_months);
    const base = { cat: 'drafts', link: `#doc-${d.id}`, doc_id: d.id };
    if (due >= t && due <= addDays(t, cfg.get('doc_review_lead_days'))) await once(`doc-due:${d.id}:${due}`, async () => notify(await docMembers(d, 'approve'), { ...base, kind: 'doc.review_due', title: `“${d.title}” is due for its full review by ${due}` }));
    if (due < t) await once(`doc-late:${d.id}:${due}`, async () => notify(await docMembers(d, 'approve'), { ...base, kind: 'doc.review_overdue', title: `“${d.title}” was due for its full review on ${due}` }));
  }
  // Versions published with a later effective date: tell followers when they take effect.
  const vs = await db('doc_versions').join('docs', 'docs.id', 'doc_versions.doc_id').whereNull('docs.deleted_at').where('doc_versions.effective_on', '<=', t).andWhere('doc_versions.published_at', '<', t + 'T00:00:00')
    .andWhere('doc_versions.effective_on', '>=', addDays(t, -3)).select('doc_versions.doc_id', 'doc_versions.version', 'doc_versions.edition', 'doc_versions.change_no', 'doc_versions.effective_on', 'docs.title');
  for (const v of vs) {
    const doc = await db('docs').where({ id: v.doc_id }).first();
    if (doc && v.version > 1) await once(`eff:${v.doc_id}:${v.version}`, async () => notify(await followersOf(doc), { cat: 'following', kind: 'doc.effective', title: `Edition ${v.edition || 1}, Change ${v.change_no || 0} of “${v.title}” is now in effect`, link: `#doc-${v.doc_id}`, doc_id: v.doc_id }));
  }
}
async function tick(d = new Date()) {
  try { await reminders(); await flushMail(); await sendDigests(d); } catch (e) { console.error('notifications:', e.message); }
}
function startScheduler() {
  setTimeout(() => tick(), 5000);
  return setInterval(() => tick(), 5 * 60e3);
}

module.exports = { once, CATS, notify, flushMail, sendDigests, reminders, tick, startScheduler, prefsOf, validEmail, mailSettings, getSetting, putSetting, sendMail,
  setTestTransport, noteOrigin, siteUrl, makeToken, checkToken, useToken, deptMembers, docMembers, followersOf, deciders, once, GRANT_PERM };
