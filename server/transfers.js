'use strict';
// RM-32.5 transfer to Records and RM-32.6 disposal, following AI RM10 and the retention rules of RM-32.8.
//  - An archived county record whose rule says "transfer to Records" falls due a set time after it
//    became obsolete (the rule's "after" years, one year by default for policies, 1.21.2.511 NMAC).
//    Its Records Liaison and the Records Manager hear at each notice lead time (90 and 30 days by
//    default) and on the day, and it's listed under Needs attention until it's done.
//  - They make the records package (every version as PDF/A, the data file, release copies) and,
//    once Records has it, record Records' confirmation: who, the date and Records' reference.
//  - A rule that says "destroy" skips the transfer: it needs County Legal's approval only.
//  - Disposing of PACT's copy needs Records' confirmation (for a transfer) and County Legal's approval
//    (name, date, reference; unless records settings say Legal's approval isn't needed), and no legal
//    hold. Then the document, its versions, memos, files and release copies are deleted, and a small
//    record stays behind (title, dates, references) so a search still finds what happened to it.
//  - Superseded versions of live documents are offered as a package every so many months (records
//    settings) once they've been superseded a year; Records confirms them the same way and PACT
//    keeps its copies (History and In effect on a date still work).
//  - "Kept in PACT" in records settings (Records approved PACT holding the records) turns all of this off.
const { db } = require('./db');
const N = require('./notify');

const now = () => new Date().toISOString();
const J = (s, d) => { try { return typeof s === 'string' ? JSON.parse(s) : (s == null ? d : s); } catch (e) { return d; } };
const addYears = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCFullYear(t.getUTCFullYear() + n); return t.toISOString().slice(0, 10); };
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const addMonths = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCMonth(t.getUTCMonth() + n); return t.toISOString().slice(0, 10); };

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc, today } = H;

  // When a document's transfer (or destruction) falls due under its rule, or null
  async function dueOf(doc, S) {
    if (S.keep_in_pact || !H.isRecord(doc) || !doc.archived_on) return null;
    const r = await H.ruleFor(doc); if (!r || !['transfer', 'destroy'].includes(r.action)) return null;
    const start = r.trigger === 'created' ? String(doc.created_at || '').slice(0, 10) : doc.archived_on;
    const yrs = r.after_years != null ? r.after_years : r.permanent ? 1 : (r.years || 0);
    return { on: addYears(start, yrs), action: r.action, rule: r };
  }
  const openRow = docId => db('records_transfers').where({ doc_id: docId, kind: 'document' }).whereNull('disposed_at').first();
  async function liaisonOf(deptId) { return ((await db('departments').where({ id: deptId }).first()) || {}).records_liaison || null; }

  // The transfer part of a document's Records panel
  async function info(req, doc, acc) {
    const S = await H.recordsSettings(), u = req.user;
    const isRec = await H.canRecordsUser(u), isLegal = await H.canHoldUser(u), liaison = (await liaisonOf(doc.dept_id)) === u.id;
    const due = await dueOf(doc, S), row = await openRow(doc.id), holds = await H.activeHolds(doc.id);
    const sup = (await db('records_transfers').where({ doc_id: doc.id, kind: 'superseded' }).orderBy('id', 'desc')).map(r => ({ id: r.id, versions: J(r.versions, []), records_on: r.records_on, records_ref: r.records_ref, records_name: r.records_name }));
    const out = { kept: S.keep_in_pact ? S.keep_note : '', due: due ? due.on : null, action: due ? due.action : null, held: holds.length > 0, superseded: sup, legal_required: !!S.legal_required, legal_label: S.legal_label };
    if (row) Object.assign(out, { row: { id: row.id, package_at: row.package_at, records: row.records_on ? { name: row.records_name, on: row.records_on, ref: row.records_ref } : null, legal: row.legal_on ? { name: row.legal_name, on: row.legal_on, ref: row.legal_ref } : null } });
    const t = today(), open = !!(due && due.on <= t);
    out.can = {
      confirm: !!(open && due.action === 'transfer' && (isRec || liaison) && !(row && row.records_on) && !out.held),
      legal: !!(open && isLegal && (!row || !row.legal_on) && !out.held && S.legal_required && (due.action === 'destroy' || (row && row.records_on))),
      dispose: !!(open && isRec && !out.held && (due.action === 'destroy' || !!(row && row.records_on)) && (!S.legal_required || !!(row && row.legal_on))),
      superseded: !!((isRec || liaison) && !S.keep_in_pact && H.isRecord(doc)),
    };
    return out;
  }
  const baseInfo = H.recordsInfo;
  H.recordsInfo = async (req, doc, acc) => { const r = await baseInfo(req, doc, acc); if (r && r.record && req.user) r.transfer_state = await info(req, doc, acc); return r; };

  // Versions superseded more than a year ago and not yet confirmed as transferred
  async function supersededDue(doc) {
    const vs = await db('doc_versions').where({ doc_id: doc.id }).orderBy('version').select('version', 'effective_on', 'published_at', 'edition', 'change_no');
    const done = new Set((await db('records_transfers').where({ doc_id: doc.id, kind: 'superseded' }).whereNotNull('records_on')).flatMap(r => J(r.versions, [])));
    const cut = addYears(today(), -1), out = [];
    vs.forEach((v, i) => { const next = vs[i + 1]; if (!next) return; const sup = next.effective_on || String(next.published_at || '').slice(0, 10); if (sup && sup <= cut && !done.has(v.version)) out.push(v.version); });
    return out;
  }

  const mustDoc = async req => { need(req); return ctxDoc(req, req.params.id); };
  async function rowFor(doc) {
    let row = await openRow(doc.id);
    if (!row) { const [id] = await db('records_transfers').insert({ doc_id: doc.id, kind: 'document', created_at: now() }); row = await db('records_transfers').where({ id: typeof id === 'object' ? id.id : id }).first(); }
    return row;
  }
  const who = b => ({ name: str(b.name, 200), on: String(b.on || ''), ref: str(b.ref, 120) });
  function checkWho(w, what) { if (!w.name) fail(400, `Give the name of the person at ${what} who confirmed it.`); if (!isDate(w.on)) fail(400, 'Give the date.'); if (w.on > today()) fail(400, 'The date can’t be in the future.'); if (!w.ref) fail(400, `Give ${what}’s reference.`); }

  // Records' confirmation that it has the document (32.6, first half)
  app.post('/api/docs/:id/transfer/confirm', wrap(async (req, res) => {
    const { doc, acc } = await mustDoc(req), I = await info(req, doc, acc);
    if (!I.can.confirm) fail(I.held ? 409 : 403, I.held ? 'This document is on legal hold.' : 'This isn’t waiting for Records’ confirmation, or you can’t record it (the Records Manager, the people they name, and the department’s Records Liaison can).');
    const w = who(req.body || {}); checkWho(w, 'Records');
    const row = await rowFor(doc);
    await db('records_transfers').where({ id: row.id }).update({ records_name: w.name, records_on: w.on, records_ref: w.ref, records_by: req.user.id, records_at: now() });
    await audit(req, doc.dept_id, 'records.transfer_confirm', `doc:${doc.id}`, { title: doc.title, records: w.name, on: w.on, ref: w.ref });
    const legal = (await H.recordsSettings()).legal;
    if ((await H.recordsSettings()).legal_required && legal.length) await N.notify(legal, { cat: 'admin', kind: 'records.legal', actor: req.user.id, doc_id: doc.id, link: `#doc-${doc.id}`, title: `“${doc.title}” was transferred to Records and needs County Legal’s approval before PACT’s copy is disposed of` });
    res.json({ ok: true });
  }));
  // County Legal's approval (32.6, second half)
  app.post('/api/docs/:id/transfer/legal', wrap(async (req, res) => {
    const { doc, acc } = await mustDoc(req), I = await info(req, doc, acc);
    if (!I.can.legal) fail(I.held ? 409 : 403, I.held ? 'This document is on legal hold.' : 'This isn’t waiting for County Legal’s approval, or you can’t record it (the people named as County Legal in records settings can).');
    const w = who(req.body || {}); checkWho(w, 'County Legal');
    const row = await rowFor(doc);
    await db('records_transfers').where({ id: row.id }).update({ legal_name: w.name, legal_on: w.on, legal_ref: w.ref, legal_by: req.user.id, legal_at: now() });
    await audit(req, doc.dept_id, 'records.legal_approve', `doc:${doc.id}`, { title: doc.title, legal: w.name, on: w.on, ref: w.ref });
    res.json({ ok: true });
  }));
  // Disposing of PACT's copy
  app.post('/api/docs/:id/transfer/dispose', wrap(async (req, res) => {
    const { doc, acc } = await mustDoc(req), I = await info(req, doc, acc);
    if (!I.can.dispose) fail(I.held ? 409 : 403, I.held ? 'This document is on legal hold.' : 'This can’t be disposed of yet: it needs Records’ confirmation and County Legal’s approval first, and only the records people dispose of it.');
    if (String((req.body || {}).confirm || '').trim() !== doc.title.trim()) fail(400, 'Type the document’s title to confirm.');
    const row = await rowFor(doc), dept = await db('departments').where({ id: doc.dept_id }).first();
    const first = await db('doc_versions').where({ doc_id: doc.id }).orderBy('version').first();
    const versions = Number((await db('doc_versions').where({ doc_id: doc.id }).count({ n: '*' }))[0].n);
    const transfer = { action: I.action, records: row.records_on ? { name: row.records_name, on: row.records_on, ref: row.records_ref } : null, legal: row.legal_on ? { name: row.legal_name, on: row.legal_on, ref: row.legal_ref } : null };
    await db('disposed_docs').insert({ id: doc.id, dept_id: doc.dept_id, dept_code: dept ? dept.code : '', title: doc.title, type: doc.type, first_published: first ? first.published_at : null,
      archived_on: doc.archived_on, archive_reason: doc.archive_reason, versions, transfer: JSON.stringify(transfer), disposed_at: now(), disposed_by: req.user.name });
    await db('records_transfers').where({ id: row.id }).update({ disposed_at: now(), disposed_by: req.user.id });
    if (H.purgeReleases) await H.purgeReleases(doc.id);
    for (const t of ['ack_people']) { const reqs = (await db('ack_reqs').where({ doc_id: doc.id }).select('id')).map(r => r.id); if (reqs.length) await db(t).whereIn('req_id', reqs).del(); }
    for (const t of ['ack_reqs', 'labor_records', 'agr_articles', 'agr_confirms', 'agr_corrections', 'agr_reports', 'agr_loads', 'agr_amendments', 'pins'])
      await db(t).where({ doc_id: doc.id }).del().catch(() => {});
    await H.purgeDoc(doc, req);
    await audit(req, doc.dept_id, 'records.dispose', `doc:${doc.id}`, { title: doc.title, ...transfer });
    res.json({ ok: true });
  }));
  // Superseded versions: Records' confirmation that it has them (PACT keeps its copies)
  app.get('/api/docs/:id/transfer/superseded', wrap(async (req, res) => {
    const { doc, acc } = await mustDoc(req), I = await info(req, doc, acc);
    if (!I.can.superseded) fail(403, 'Superseded-version transfers are for the records people and the department’s Records Liaison.');
    res.json({ versions: await supersededDue(doc) });
  }));
  app.post('/api/docs/:id/transfer/superseded', wrap(async (req, res) => {
    const { doc, acc } = await mustDoc(req), I = await info(req, doc, acc);
    if (!I.can.superseded) fail(403, 'Superseded-version transfers are for the records people and the department’s Records Liaison.');
    if (I.held) fail(409, 'This document is on legal hold.');
    const due = await supersededDue(doc), vs = (Array.isArray(req.body.versions) ? req.body.versions : []).map(Number).filter(v => due.includes(v));
    if (!vs.length) fail(400, 'Choose the superseded versions Records received.');
    const w = who(req.body || {}); checkWho(w, 'Records');
    await db('records_transfers').insert({ doc_id: doc.id, kind: 'superseded', versions: JSON.stringify(vs), records_name: w.name, records_on: w.on, records_ref: w.ref, records_by: req.user.id, records_at: now(), created_at: now(), created_by: req.user.id });
    await audit(req, doc.dept_id, 'records.superseded_confirm', `doc:${doc.id}`, { title: doc.title, versions: vs, records: w.name, on: w.on, ref: w.ref });
    res.json({ ok: true, versions: vs });
  }));
  // The package endpoint notes on the open transfer when a package was made for it
  H.notePackage = async (doc, sha) => { const row = await openRow(doc.id); if (row) await db('records_transfers').where({ id: row.id }).update({ package_sha: sha, package_at: now() }); };

  // The Records page's overview: what's due, waiting for Legal, ready to dispose, and disposed
  async function overview() {
    const S = await H.recordsSettings(), t = today(), out = { coming: [], due: [], legal: [], dispose: [], superseded: [], disposed: [], kept: S.keep_in_pact ? S.keep_note : '' };
    if (!S.keep_in_pact) {
      const docs = await db('docs').join('departments', 'departments.id', 'docs.dept_id').whereNull('docs.deleted_at').whereNotNull('docs.published_version').select('docs.*', 'departments.code as dept_code');
      for (const d of docs) {
        if (!H.isRecord(d)) continue;
        const held = (await H.activeHolds(d.id)).length > 0;
        const due = await dueOf(d, S);
        if (due) {
          const row = await openRow(d.id), x = { id: d.id, title: d.title, dept: d.dept_code, due: due.on, action: due.action, held, records: row && row.records_on ? row.records_ref : null, legal: row && row.legal_on ? row.legal_ref : null, package_at: row ? row.package_at : null };
          if (due.on > t) { if (due.on <= addDays(t, Math.max(...S.leads, 0))) out.coming.push(x); }
          else if (due.action === 'transfer' && !x.records) out.due.push(x);
          else if (S.legal_required && !x.legal) out.legal.push(x);
          else out.dispose.push(x);
        }
        if (!d.archived_at) { const vs = await supersededDue(d); if (vs.length) out.superseded.push({ id: d.id, title: d.title, dept: d.dept_code, versions: vs.length }); }
      }
    }
    out.disposed = (await db('disposed_docs').orderBy('disposed_at', 'desc').limit(200)).map(x => ({ id: x.id, title: x.title, dept: x.dept_code, archived_on: x.archived_on, disposed_at: x.disposed_at, by: x.disposed_by, transfer: J(x.transfer, {}) }));
    return out;
  }
  app.get('/api/records/transfers', wrap(async (req, res) => {
    const u = need(req), isRec = await H.canRecordsUser(u), isLegal = await H.canHoldUser(u);
    const mine = (await db('departments').where({ records_liaison: u.id }).select('code')).map(d => d.code);
    if (!isRec && !isLegal && !mine.length) fail(403, 'This is for the records people, County Legal and the departments’ Records Liaisons.');
    const O = await overview();
    if (!isRec && !isLegal) for (const k of ['coming', 'due', 'legal', 'dispose', 'superseded', 'disposed']) O[k] = O[k].filter(x => mine.includes(x.dept));
    res.json(O);
  }));

  // Reminders: each notice lead time before it's due, then on the day (once each); superseded
  // packages once per offer period
  H.transferTick = async () => {
    const S = await H.recordsSettings(); if (S.keep_in_pact) return;
    const t = today(), docs = await db('docs').whereNull('deleted_at').whereNotNull('archived_on').whereNotNull('published_version');
    for (const d of docs) {
      const due = await dueOf(d, S); if (!due || (await H.activeHolds(d.id)).length) continue;
      const row = await openRow(d.id); if (row && (row.records_on || row.legal_on)) continue;
      const to = [S.manager_id, await liaisonOf(d.dept_id)].filter(Boolean);
      if (!to.length) continue;
      const what = due.action === 'transfer' ? 'transfer to Records' : 'disposal (with County Legal’s approval)';
      for (const L of S.leads) if (t >= addDays(due.on, -L) && t < due.on)
        await N.once(`xfer-lead:${d.id}:${due.on}:${L}`, () => N.notify(to, { cat: 'admin', kind: 'records.due', doc_id: d.id, link: `#doc-${d.id}`, title: `“${d.title}” is due for ${what} on ${due.on}` }));
      if (t >= due.on) await N.once(`xfer-due:${d.id}:${due.on}`, () => N.notify(to, { cat: 'admin', kind: 'records.due', doc_id: d.id, link: `#doc-${d.id}`, title: `“${d.title}” is now due for ${what}` }));
    }
    // superseded versions, offered every package_months
    const period = Math.floor(Date.parse(t) / (S.package_months * 30.44 * 864e5));
    for (const d of await db('docs').whereNull('deleted_at').whereNull('archived_at').whereNotNull('published_version')) {
      if (!H.isRecord(d)) continue;
      const vs = await supersededDue(d); if (!vs.length) continue;
      const to = [S.manager_id, await liaisonOf(d.dept_id)].filter(Boolean); if (!to.length) continue;
      await N.once(`xfer-sup:${d.id}:${period}`, () => N.notify(to, { cat: 'admin', kind: 'records.superseded', doc_id: d.id, link: `#doc-${d.id}`, title: `${vs.length} superseded version${vs.length === 1 ? '' : 's'} of “${d.title}” can go to Records` }));
    }
  };

  // Needs attention: the records people, County Legal and each department's Records Liaison
  H.transferAttention = async u => {
    const items = [], isRec = await H.canRecordsUser(u), isLegal = await H.canHoldUser(u);
    const mine = (await db('departments').where({ records_liaison: u.id }).select('code')).map(d => d.code);
    if (!isRec && !isLegal && !mine.length) return items;
    const O = await overview(), mineOnly = L => isRec ? L : L.filter(x => mine.includes(x.dept));
    const add = (kind, n, text) => { if (n) items.push({ kind, dept: null, count: n, text, link: '#admin/records/transfers' }); };
    add('xfer-due', mineOnly(O.due).length, `${mineOnly(O.due).length} document${mineOnly(O.due).length === 1 ? ' is' : 's are'} due for transfer to Records`);
    if (isLegal) add('xfer-legal', O.legal.length, `${O.legal.length} document${O.legal.length === 1 ? ' needs' : 's need'} County Legal’s approval before disposal`);
    if (isRec) add('xfer-dispose', O.dispose.length, `${O.dispose.length} document${O.dispose.length === 1 ? ' is' : 's are'} ready for PACT’s copy to be disposed of`);
    add('xfer-sup', mineOnly(O.superseded).length, `${mineOnly(O.superseded).length} document${mineOnly(O.superseded).length === 1 ? ' has' : 's have'} superseded versions to transfer`);
    return items;
  };
  const baseAtt = H.attentionFor;
  if (baseAtt) H.attentionFor = async u => [...await baseAtt(u), ...await H.transferAttention(u)];

  // A disposed document still answers a search for its title, for its department, the records people and site admins
  H.disposedHits = async (u, has) => {
    const rows = (await db('disposed_docs').select('*')).filter(x => has(x.title)); if (!rows.length) return [];
    const isRec = u.is_admin || await H.canRecordsUser(u);
    const mine = new Set((await db('memberships').where({ user_id: u.id }).select('dept_id')).map(m => m.dept_id));
    return rows.filter(x => isRec || mine.has(x.dept_id)).map(x => { const tr = J(x.transfer, {});
      return { doc_id: x.id, doc_title: x.title, dept: x.dept_code, where: 'Disposed of', score: 1, link: '#admin/records/transfers',
        text: tr.records ? `Transferred to Records on ${tr.records.on}, ref. ${tr.records.ref}. PACT’s copy was disposed of on ${x.disposed_at.slice(0, 10)}.` : `Destroyed under its retention rule with County Legal’s approval${tr.legal ? ` (ref. ${tr.legal.ref})` : ''} on ${x.disposed_at.slice(0, 10)}.` }; });
  };
}

module.exports = { mount };
