'use strict';
// RM-43 Settings, not code. County IT may not allow later updates, so wording and periods a county
// or department may reasonably need to change live here, each with today's value as its default:
// site admins change them under Admin → Site → Settings (each change logged), and "Reset to default"
// puts PACT's own value back. Retention and records settings are under Records (RM-32.8); document
// type names under Document types (RM-34); headers under Default header.
const { db } = require('./db');

// type: number (with min and max), text (one line), long (a paragraph), notice (a notification's wording)
const DEFS = [
  // Time periods
  { key: 'bin_days', group: 'periods', type: 'number', def: 30, min: 1, max: 365, label: 'Days a deleted document stays in the recycle bin', help: 'A department admin can restore it until then; after that it’s removed for good. Published documents are county records and are never removed this way.' },
  { key: 'viewas_minutes', group: 'periods', type: 'number', def: 30, min: 5, max: 240, label: 'Minutes a “View as” session lasts', help: 'A site or department admin seeing PACT as someone else is switched back after this long.' },
  { key: 'doc_review_lead_days', group: 'periods', type: 'number', def: 30, min: 1, max: 365, label: 'Days before a full review is due that approvers are reminded', help: 'They’re reminded again when it’s overdue.' },
  { key: 'review_soon_days', group: 'periods', type: 'number', def: 2, min: 0, max: 60, label: 'Days before a review assignment is due that the reviewer is reminded', help: 'Also used for subject-matter expert reviews.' },
  { key: 'expert_days', group: 'periods', type: 'number', def: 14, min: 1, max: 180, label: 'Days a subject-matter expert has to review their parts', help: 'When their review comes up, the assignment is due this many days later.' },
  { key: 'memo_expiring_days', group: 'periods', type: 'number', def: 7, min: 1, max: 90, label: 'Days before a memo expires that its decision-makers are reminded', help: '' },
  { key: 'ack_days', group: 'periods', type: 'number', def: 14, min: 1, max: 180, label: 'Days people have to confirm they’ve read a document', help: 'Used when no due date is given, and as the least time someone new to the department gets.' },
  { key: 'ack_soon_days', group: 'periods', type: 'number', def: 2, min: 0, max: 60, label: 'Days before a read confirmation is due that people are reminded', help: '' },
  { key: 'grant_default_days', group: 'periods', type: 'number', def: 365, min: 1, max: 3650, label: 'Days read access lasts when it’s approved without an end date', help: '' },
  { key: 'grant_expiring_days', group: 'periods', type: 'number', def: 14, min: 1, max: 180, label: 'Days before read access ends that the person is told', help: '' },
  { key: 'reader_ending_days', group: 'periods', type: 'number', def: 7, min: 1, max: 180, label: 'Days before a document role with an end date ends that the department is told', help: '' },
  // Wording
  { key: 'org_name', group: 'wording', type: 'text', def: 'Bernalillo County', max: 120, label: 'Organization name', help: 'Shown on the sign-in page and at the foot of emails. Printed headers have their own name under Default header.' },
  { key: 'app_subtitle', group: 'wording', type: 'text', def: 'Policy Approval & Creation Tracker', max: 120, label: 'Name shown beside PACT', help: 'In the top bar and on the sign-in page.' },
  { key: 'signin_note', group: 'wording', type: 'long', def: '', max: 1000, label: 'Note on the sign-in page', help: 'For example an authorized-use notice. Leave blank for none.' },
  { key: 'agreement_banner', group: 'wording', type: 'text', def: 'Searchable copy. The signed agreement governs.', max: 300, label: 'Note at the top of each article of an agreement', help: 'A link to the signed PDF follows it.' },
  { key: 'help_contact', group: 'wording', type: 'text', def: '', max: 300, label: 'Who to contact with questions about PACT', help: 'Shown on the Help page and with error messages as “Questions? Contact …”. For example: Tyler Leaf, BCECC, ext. 1234. Leave blank for none.' },
  { key: 'blank_page', group: 'wording', type: 'text', def: 'This page intentionally left blank', max: 120, label: 'Note printed on blank pages', help: 'On the blank pages PACT adds for double-sided printing, when the header has it turned on.' },
  // Email
  { key: 'mail_subject_prefix', group: 'email', type: 'text', def: 'PACT: ', max: 40, label: 'Start of every email subject', help: 'The notice itself follows. Include a space at the end if you want one.', raw: true },
  { key: 'mail_greeting', group: 'email', type: 'text', def: 'Hi {name},', max: 120, label: 'Greeting', help: '{name} is the person’s name.' },
  { key: 'mail_button', group: 'email', type: 'text', def: 'Open in PACT', max: 40, label: 'Button and link text', help: '' },
  { key: 'mail_footer', group: 'email', type: 'long', def: 'You get this email from PACT (Policy Approval & Creation Tracker). Choose which emails you get under Notifications in PACT.', max: 600, label: 'Small print at the foot of every email', help: '{org} is the organization name.' },
  { key: 'digest_intro', group: 'email', type: 'text', def: 'Here’s what happened in PACT since your last daily email:', max: 200, label: 'Opening line of the daily email', help: '' },
];

// Each kind of notice, so its wording can be changed. A template may use {default} (PACT's own
// wording), {doc} (the document's title) and {dept} (its department's code). Emails never carry
// document text beyond titles, whatever the wording says.
const NOTICES = [
  ['doc.published', 'A document you follow was published'], ['doc.effective', 'An approved version took effect'], ['doc.review_due', 'A full review is coming due'], ['doc.review_overdue', 'A full review is overdue'], ['doc.review_ready', 'Every part has been reviewed, so the full review can be marked'],
  ['draft.submitted', 'A draft was sent for approval'], ['draft.returned', 'A draft was sent back'], ['draft.conflict', 'A published change also changed parts of a draft'], ['chain.turn', 'It’s your turn in an approval chain'], ['chain.done', 'An approval chain finished'], ['chain.member', 'Taken out of an approval chain'],
  ['review.assigned', 'You were asked to review'], ['review.changed', 'Your review assignment changed'], ['review.withdrawn', 'Your review was withdrawn'], ['review.due', 'Your review is due soon'], ['review.overdue', 'Your review is overdue'], ['review.sent', 'A review was sent'], ['review.amended', 'A sent review was changed'], ['review.no_changes', 'A reviewer found no changes needed'], ['review.expert', 'A subject-matter expert review came up'],
  ['suggestion.new', 'A change was suggested'], ['suggestion.*', 'Your suggested change was decided'], ['agreement.load', 'A new version of an agreement needs your confirmation'], ['records.due', 'A document is coming due for transfer to Records or disposal'], ['records.legal', 'A transferred document needs County Legal’s approval'], ['records.superseded', 'Superseded versions can go to Records'], ['agreement.report', 'A transcription error was reported in an agreement'], ['agreement.report.*', 'Your report about an agreement was answered'],
  ['memo.*', 'A memo was added, adopted, extended or rescinded'], ['memo.expiring', 'A memo is about to expire'], ['memo.expired', 'A memo expired and needs confirming'], ['memo.review', 'A memo is due for its yearly review'],
  ['ack.required', 'You’re asked to confirm you’ve read a document'], ['ack.remind', 'A reminder to confirm you’ve read a document'], ['ack.due', 'A read confirmation is due soon'], ['ack.overdue', 'A read confirmation is overdue'],
  ['labor.published', 'A union-shop document was published (union representatives)'],
  ['access.requested', 'Someone asked for read access'], ['access.approved', 'Read access was approved'], ['access.denied', 'Read access was turned down'], ['access.expiring', 'Read access is ending'],
  ['role.changed', 'Your role changed'], ['role.edited', 'A role you hold was changed'], ['group.member', 'Added to or taken out of a group'], ['people.change', 'People on a document changed'], ['people.flag', 'Someone’s part on a document needs handing over'], ['delegation', 'A delegation started or ended'], ['delegation.summary', 'What a delegate did while you were away'],
  ['account.password', 'A password was changed or reset'], ['account.email', 'Account email addresses changed'], ['account.name', 'Account name changed'], ['account.deactivated', 'An account was turned off'], ['account.failed', 'Failed sign-ins'],
  ['backup.problem', 'A backup didn’t work (site admins)'],
];
for (const [kind, label] of NOTICES) DEFS.push({ key: `notice.${kind}`, group: 'notices', type: 'notice', def: '', max: 300, label, kind, help: '' });
const BY = Object.fromEntries(DEFS.map(d => [d.key, d]));

let cache = null;
async function load() { const r = await db('settings').where({ key: 'site_settings' }).first().catch(() => null); cache = r && r.value ? JSON.parse(r.value) : {}; return cache; }
// The value now: the site's own, or PACT's default. Callers that run before anything is loaded get the default.
const get = key => { const d = BY[key]; if (!d) throw new Error(`No setting ${key}`); return cache && cache[key] !== undefined ? cache[key] : d.def; };
const ready = async () => { if (!cache) await load(); };
function clean(d, v) {
  if (v === null) return null; // back to the default
  if (d.type === 'number') { const n = Number(v); if (!Number.isInteger(n) || n < d.min || n > d.max) throw new Error(`${d.label}: give a whole number from ${d.min} to ${d.max}.`); return n; }
  let s = String(v == null ? '' : v); if (!d.raw) s = s.trim();
  if (d.type !== 'long') s = s.replace(/[\r\n]+/g, ' ');
  if (s.length > d.max) throw new Error(`${d.label}: keep it under ${d.max} characters.`);
  if (d.type !== 'notice' && d.type !== 'long' && !s && d.def) throw new Error(`${d.label} can’t be empty. Use Reset to go back to PACT’s wording.`);
  return s;
}
async function save(changes) {
  await ready();
  const next = { ...cache }, changed = {};
  for (const [k, v] of Object.entries(changes || {})) {
    const d = BY[k]; if (!d) throw new Error(`There’s no setting called ${k}.`);
    const c = clean(d, v);
    if (c === null || (c === d.def && d.type !== 'notice') || (d.type === 'notice' && c === '')) { if (k in next) { delete next[k]; changed[k] = null; } }
    else if (next[k] !== c) { next[k] = c; changed[k] = c; }
  }
  const row = { key: 'site_settings', value: JSON.stringify(next), updated_at: new Date().toISOString() };
  if (await db('settings').where({ key: 'site_settings' }).first()) await db('settings').where({ key: 'site_settings' }).update(row); else await db('settings').insert(row);
  cache = next;
  return changed;
}
// A notice's wording: the site's template for this kind (or its family, such as suggestion.*), filled in.
const fill = (t, vars) => String(t).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
function noticeTitle(kind, vars) {
  if (!cache) return vars.default;
  const fam = String(kind || '').split('.'); let t = cache[`notice.${kind}`];
  for (let i = fam.length - 1; !t && i > 0; i--) t = cache[`notice.${fam.slice(0, i).join('.')}.*`];
  return t ? fill(t, vars) : vars.default;
}
// What every signed-in page needs (wording and the periods it mentions); the sign-in page gets the first three.
const PUBLIC = ['org_name', 'app_subtitle', 'signin_note', 'help_contact'];
const CLIENT = [...PUBLIC, 'agreement_banner', 'blank_page', 'bin_days', 'doc_review_lead_days', 'viewas_minutes', 'ack_days', 'grant_default_days'];
const pick = keys => Object.fromEntries(keys.map(k => [k, get(k)]));

module.exports = { DEFS, BY, load, ready, get, save, noticeTitle, fill, PUBLIC, CLIENT, pick };
