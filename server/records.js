'use strict';
// RM-32 (first round) Records retention, following the county's Administrative Instruction RM10
// (Management of County Records) and the state schedules it adopts (1.21.2 NMAC). PACT is the working
// system, not the archive of record: it keeps documents while they're in use, then hands superseded and
// dead ones to the county's Records Management Program (the transfer and disposal steps come in the
// second round). This round:
//  - RM-32.8 records settings: retention rules (kept by site admins and the people they name, the
//    county Records Manager first), a default rule per document type and for memos, a rule per document
//    when it differs (with a reason), the Records Manager and each department's Records Liaison, notice
//    lead times, how often superseded-version packages are offered, and whether disposal needs County
//    Legal's approval. Nothing about retention is fixed in code; every change is logged.
//  - RM-32.3 non-records (RM10 II.C): anything never published, and documents marked "Non-record"
//    (test documents, practice copies, an agreement brought in by mistake) with a reason, can be
//    deleted. Anything ever published is a county record: it's archived, not deleted.
//  - RM-32.4 archive: an approver archives a document that's no longer in effect, with an effective
//    date and a reason. It leaves the Documents page, the dashboard and search, is read-only, and stays
//    reachable from the Archived list with its full history. It can be brought back.
//  - RM-32.7 legal holds: County Legal (or a site admin on Legal's instruction) holds a document with a
//    reference; a held document can't be deleted, transferred or disposed of until the hold is lifted.
const { db } = require('./db');
const N = require('./notify');

const now = () => new Date().toISOString();
const TRIGGERS = { obsolete: 'superseded or obsolete', archived: 'archived', created: 'created', term_end: 'the end of its term' };
const ACTIONS = { transfer: 'transfer to Records', destroy: 'destroy (after County Legal’s approval)' };
const DEFAULTS = { manager_id: null, editors: [], legal: [], leads: [90, 30], package_months: 12, legal_required: true, legal_label: 'County Legal approval', memo_rule_id: null,
  // Phase 4: how records leave PACT. Every package has each version as PDF/A; the data file and the
  // drop folder are added on, and "kept in PACT" means Records has approved PACT holding them itself.
  include_data: true, drop_folder: false, keep_in_pact: false, keep_note: '',
  // RM-31.4: reasons that can show on a release copy's Withheld lines (the county's list)
  release_reasons: [] };

const ruleOut = r => r && ({ id: r.id, name: r.name, ref: r.ref || '', permanent: !!r.permanent, years: r.years == null ? null : r.years, trigger: r.trigger, action: r.action, after_years: r.after_years == null ? null : r.after_years, note: r.note || '', retired: !!r.retired });
// "Permanent; transfer to Records 1 year after superseded or obsolete"
const ruleText = r => !r ? '' : `${r.permanent ? 'Permanent' : `Keep ${r.years} year${r.years === 1 ? '' : 's'}`}; ${ACTIONS[r.action] || r.action} ${r.after_years != null ? `${r.after_years} year${r.after_years === 1 ? '' : 's'} after ` : 'after '}${TRIGGERS[r.trigger] || r.trigger}`;

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc, today, names } = H;

  async function settings() {
    const s = (await N.getSetting('records')) || {};
    return { ...DEFAULTS, ...s, leads: Array.isArray(s.leads) ? s.leads : DEFAULTS.leads, editors: s.editors || [], legal: s.legal || [] };
  }
  const canRecords = (u, S) => !!(u && (u.is_admin || u.id === S.manager_id || S.editors.includes(u.id)));
  const canHold = (u, S) => !!(u && (u.is_admin || S.legal.includes(u.id)));
  async function mustRecords(req) { need(req); const S = await settings(); if (!canRecords(req.user, S)) fail(403, 'You need Records settings for that (site admins, the Records Manager and the people they name).'); return S; }

  // A county record: anything ever published, unless marked Non-record (RM-32.3).
  // RM-48: nothing in a practice department is a record, published or not
  H.isRecord = doc => !!doc.published_version && !doc.non_record && !(H.isPractice && H.isPractice(doc.dept_id));
  H.activeHolds = async docId => db('legal_holds').where({ doc_id: docId }).whereNull('lifted_at').orderBy('placed_at');
  H.recordsSettings = settings;
  H.ruleFor = d => ruleFor(d); H.canRecordsUser = async u => canRecords(u, await settings()); H.canHoldUser = async u => canHold(u, await settings());
  H.recordsCan = async user => { const S = await settings(); return { records: canRecords(user, S), holds: canHold(user, S), liaison: !!(user && await db('departments').where({ records_liaison: user.id }).first()) }; };

  // The rule a document follows: its own, else its type's, else none set.
  async function ruleFor(doc) {
    if (doc.retention_rule_id) { const r = await db('retention_rules').where({ id: doc.retention_rule_id }).first(); if (r) return { ...ruleOut(r), text: ruleText(r), from: 'document', reason: doc.retention_reason || '' }; }
    const t = await db('doc_types').where({ key: doc.type }).first();
    if (t && t.retention_rule_id) { const r = await db('retention_rules').where({ id: t.retention_rule_id }).first(); if (r) return { ...ruleOut(r), text: ruleText(r), from: 'type' }; }
    return null;
  }

  // What the document page shows and lets this person do.
  H.recordsInfo = async (req, doc, acc) => {
    const S = await settings(), u = req.user;
    const holds = await H.activeHolds(doc.id);
    const NA = await H.nameHist([doc.non_record_by, doc.archived_by, ...holds.map(h => h.placed_by)]); // RM-47.4: the name at the time
    const nm = { nr: NA(doc.non_record_by, doc.non_record_at), ar: NA(doc.archived_by, doc.archived_at) };
    const rec = H.isRecord(doc), seeHolds = acc.member || acc.archive || canRecords(u, S) || canHold(u, S);
    return {
      record: rec, practice: !!(H.isPractice && H.isPractice(doc.dept_id)),
      non_record: doc.non_record ? { reason: doc.non_record_reason || '', by: nm.nr, at: doc.non_record_at } : null,
      archived: doc.archived_at ? { on: doc.archived_on, reason: doc.archive_reason || '', by: nm.ar, at: doc.archived_at } : null,
      rule: acc.member || canRecords(u, S) ? await ruleFor(doc) : undefined,
      holds: seeHolds ? holds.map(h => ({ id: h.id, ref: h.ref, reason: h.reason || '', by: NA(h.placed_by, h.placed_at), at: h.placed_at })) : holds.length ? [{ held: true }] : [],
      can: {
        archive: !!acc.archive && !doc.archived_at && !!doc.published_version,
        unarchive: !!acc.archive && !!doc.archived_at,
        non_record: !!(acc.delete || acc.correct || (u && u.is_admin)),
        rule: canRecords(u, S), hold: canHold(u, S),
        // Phase 4: the records package (every version as PDF/A): records people, the department's
        // Records Liaison and the document's approvers, for a county record
        package: rec && !!u && (canRecords(u, S) || !!acc.archive || ((await db('departments').where({ id: doc.dept_id }).first()) || {}).records_liaison === u.id),
      },
      transfer: rec ? { data: !!S.include_data, folder: !!(S.drop_folder && H.dropDir && H.dropDir()), kept: S.keep_in_pact ? S.keep_note : '' } : undefined,
    };
  };
  // Deleting: only what isn't a county record, and nothing on legal hold.
  H.mayDelete = async doc => {
    if (H.practiceMap) await H.practiceMap();
    if ((await H.activeHolds(doc.id)).length) fail(409, 'This document is on legal hold, so it can’t be deleted until County Legal lifts the hold.');
    if (H.isRecord(doc)) fail(409, 'This document has been published, so it’s a county record and can’t be deleted. Archive it when it’s no longer in effect. If it’s a test document, a practice copy or something brought in by mistake, mark it Non-record first.');
  };

  /* ----- settings (RM-32.8) ----- */
  app.get('/api/records/settings', wrap(async (req, res) => {
    const S = await mustRecords(req);
    const rules = (await db('retention_rules').orderBy('id')).map(r => ({ ...ruleOut(r), text: ruleText(r) }));
    const types = await db('doc_types').whereNull('dept_id').orderBy('id').select('key', 'name', 'retention_rule_id', 'retired');
    const depts = await db('departments').orderBy('code').select('id', 'code', 'name', 'records_liaison');
    const users = await db('users').where({ active: true }).orderBy('last_name').orderBy('first_name').select('id', 'name');
    const holds = await db('legal_holds').join('docs', 'docs.id', 'legal_holds.doc_id').whereNull('legal_holds.lifted_at').orderBy('legal_holds.placed_at', 'desc')
      .select('legal_holds.*', 'docs.title');
    const nm = await names(holds.map(h => h.placed_by));
    res.json({ settings: S, can_people: !!req.user.is_admin, drop_dir: !!H.dropDir(), pdf_engine: await H.pdfEngine(), rules, triggers: TRIGGERS, actions: ACTIONS,
      types: types.map(t => ({ key: t.key, name: t.name, rule_id: t.retention_rule_id, retired: !!t.retired })),
      depts: depts.map(d => ({ id: d.id, code: d.code, name: d.name, liaison_id: d.records_liaison })), users,
      holds: holds.map(h => ({ id: h.id, doc_id: h.doc_id, title: h.title, ref: h.ref, reason: h.reason || '', by: nm[h.placed_by] || '', at: h.placed_at })) });
  }));
  const userIds = async list => { const ids = [...new Set((Array.isArray(list) ? list : []).map(Number).filter(Boolean))].slice(0, 50); return ids.length ? (await db('users').whereIn('id', ids).select('id')).map(x => x.id) : []; };
  app.put('/api/records/settings', wrap(async (req, res) => {
    const S = await mustRecords(req), b = req.body || {}, up = { ...S };
    // who holds Records settings and Legal holds is the site admins' call
    if (b.manager_id !== undefined || b.editors !== undefined || b.legal !== undefined) {
      if (!req.user.is_admin) fail(403, 'Only site admins choose the Records Manager and who can change records settings or place legal holds.');
      if (b.manager_id !== undefined) up.manager_id = (await userIds([b.manager_id]))[0] || null;
      if (b.editors !== undefined) up.editors = await userIds(b.editors);
      if (b.legal !== undefined) up.legal = await userIds(b.legal);
    }
    if (b.leads !== undefined) {
      const l = [...new Set((Array.isArray(b.leads) ? b.leads : String(b.leads).split(/[ ,]+/)).map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 730))].sort((a, c) => c - a).slice(0, 4);
      if (!l.length) fail(400, 'Give at least one notice lead time, in days.');
      up.leads = l;
    }
    if (b.package_months !== undefined) { const n = Number(b.package_months); if (!Number.isInteger(n) || n < 1 || n > 120) fail(400, 'Offer superseded-version packages every 1 to 120 months.'); up.package_months = n; }
    if (b.legal_required !== undefined) up.legal_required = !!b.legal_required;
    if (b.legal_label !== undefined) up.legal_label = str(b.legal_label, 80) || DEFAULTS.legal_label;
    if (b.release_reasons !== undefined) up.release_reasons = [...new Set((Array.isArray(b.release_reasons) ? b.release_reasons : String(b.release_reasons).split('\n')).map(x => str(x, 200)).filter(Boolean))].slice(0, 40);
    if (b.include_data !== undefined) up.include_data = !!b.include_data;
    if (b.drop_folder !== undefined) { if (b.drop_folder && !H.dropDir()) fail(400, 'No drop folder is set up on the server. IT sets RECORDS_DROP_DIR (see the README).'); up.drop_folder = !!b.drop_folder; }
    if (b.keep_in_pact !== undefined) { up.keep_in_pact = !!b.keep_in_pact; up.keep_note = up.keep_in_pact ? str(b.keep_note, 300) : ''; if (up.keep_in_pact && !up.keep_note) fail(400, 'Say who approved PACT keeping the records itself, and when (for example "Records Manager, memo 2027-04").'); }
    if (b.memo_rule_id !== undefined) up.memo_rule_id = b.memo_rule_id ? ((await db('retention_rules').where({ id: Number(b.memo_rule_id) }).first()) || fail(400, 'Pick a retention rule.')).id : null;
    await N.putSetting('records', up);
    const changed = Object.keys(up).filter(k => JSON.stringify(up[k]) !== JSON.stringify(S[k]));
    if (changed.length) await audit(req, null, 'records.settings', 'records', Object.fromEntries(changed.map(k => [k, up[k]])));
    res.json({ ok: true, settings: up });
  }));
  function cleanRule(b) {
    const name = str(b.name, 120); if (!name) fail(400, 'Give the rule a name.');
    const permanent = !!b.permanent, years = permanent ? null : Number(b.years);
    if (!permanent && (!Number.isInteger(years) || years < 0 || years > 200)) fail(400, 'Give how many years to keep it (0 to 200), or choose permanent.');
    if (!TRIGGERS[b.trigger]) fail(400, 'Pick what starts the clock.');
    if (!ACTIONS[b.action]) fail(400, 'Pick what happens when it’s reached.');
    if (permanent && b.action === 'destroy') fail(400, 'A permanent record is transferred to Records, not destroyed.');
    const after = b.after_years === '' || b.after_years == null ? (permanent ? null : years) : Number(b.after_years);
    if (after != null && (!Number.isInteger(after) || after < 0 || after > 200)) fail(400, 'Give the years before the action as a whole number.');
    return { name, ref: str(b.ref, 200) || null, permanent, years, trigger: b.trigger, action: b.action, after_years: after, note: str(b.note, 1000) || null };
  }
  // The documents a rule applies to, so a change shows who it affects before it's saved.
  async function affected(ruleId) {
    const types = (await db('doc_types').where({ retention_rule_id: ruleId }).select('key')).map(t => t.key);
    const q = db('docs').join('departments', 'departments.id', 'docs.dept_id').whereNull('docs.deleted_at')
      .where(w => { w.where('docs.retention_rule_id', ruleId); if (types.length) w.orWhere(x => x.whereNull('docs.retention_rule_id').whereIn('docs.type', types)); })
      .select('docs.id', 'docs.title', 'docs.archived_at', 'departments.code as dept_code').orderBy('docs.title');
    const S = await settings();
    return { docs: (await q).map(d => ({ id: d.id, title: d.title, dept_code: d.dept_code, archived: !!d.archived_at })), types, memos: S.memo_rule_id === ruleId };
  }
  app.get('/api/records/rules/:id/affected', wrap(async (req, res) => { await mustRecords(req); res.json(await affected(Number(req.params.id))); }));
  app.post('/api/records/rules', wrap(async (req, res) => {
    await mustRecords(req);
    const r = cleanRule(req.body || {});
    const [id] = await db('retention_rules').insert({ ...r, retired: false, created_at: now() });
    await audit(req, null, 'records.rule_add', `rule:${id}`, r);
    res.json({ ok: true, id });
  }));
  app.put('/api/records/rules/:id', wrap(async (req, res) => {
    await mustRecords(req);
    const old = await db('retention_rules').where({ id: Number(req.params.id) }).first();
    if (!old) fail(404, 'Rule not found.');
    if (req.body && req.body.retired !== undefined && Object.keys(req.body).length === 1) {
      const a = await affected(old.id);
      if (req.body.retired && (a.docs.length || a.types.length || a.memos)) fail(409, 'This rule is still in use. Move its document types, memos and documents to another rule first.');
      await db('retention_rules').where({ id: old.id }).update({ retired: !!req.body.retired });
      await audit(req, null, req.body.retired ? 'records.rule_retire' : 'records.rule_unretire', `rule:${old.id}`, { name: old.name });
      return res.json({ ok: true });
    }
    const r = cleanRule(req.body || {});
    await db('retention_rules').where({ id: old.id }).update(r);
    await audit(req, null, 'records.rule_change', `rule:${old.id}`, { before: ruleOut(old), after: r });
    res.json({ ok: true });
  }));
  app.put('/api/records/types/:key', wrap(async (req, res) => {
    await mustRecords(req);
    const t = await db('doc_types').where({ key: req.params.key }).first();
    if (!t) fail(404, 'Document type not found.');
    const rid = req.body.rule_id ? Number(req.body.rule_id) : null;
    if (rid && !(await db('retention_rules').where({ id: rid, retired: false }).first())) fail(400, 'Pick a retention rule.');
    await db('doc_types').where({ id: t.id }).update({ retention_rule_id: rid });
    await audit(req, null, 'records.type_rule', `type:${t.key}`, { type: t.name, rule_id: rid });
    res.json({ ok: true });
  }));
  app.put('/api/records/depts/:id', wrap(async (req, res) => {
    await mustRecords(req);
    const d = await db('departments').where({ id: Number(req.params.id) }).first();
    if (!d) fail(404, 'Department not found.');
    const lid = (await userIds([req.body.liaison_id]))[0] || null;
    await db('departments').where({ id: d.id }).update({ records_liaison: lid });
    await audit(req, d.id, 'records.liaison', `dept:${d.id}`, { liaison_id: lid });
    res.json({ ok: true });
  }));

  /* ----- a document (RM-32.3, 32.4, 32.7 and its own rule) ----- */
  app.post('/api/docs/:id/archive', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!acc.archive) fail(403, doc.type === 'agreement' ? 'You need Correct reference documents to archive an agreement.' : 'Only the document’s approvers can archive it.');
    if (doc.archived_at) fail(409, 'This document is already archived.');
    if (!doc.published_version) fail(409, 'Only a published document is archived. A document that was never published can simply be deleted.');
    const on = String(req.body.on || today()), reason = str(req.body.reason, 1000);
    if (!isDate(on)) fail(400, 'Give the date it stopped being in effect.');
    if (on > today()) fail(400, 'Archive it on or after the day it stops being in effect.');
    if (!reason) fail(400, 'Say why it’s no longer in effect (replaced, combined or rescinded, and by what).');
    await db('docs').where({ id: doc.id }).update({ archived_at: now(), archived_on: on, archived_by: req.user.id, archive_reason: reason });
    await audit(req, doc.dept_id, 'doc.archive', `doc:${doc.id}`, { title: doc.title, on, reason });
    res.json({ ok: true });
  }));
  app.post('/api/docs/:id/unarchive', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!acc.archive) fail(403, 'Only the document’s approvers can bring it back.');
    if (!doc.archived_at) fail(409, 'This document isn’t archived.');
    const reason = str(req.body.reason, 1000);
    if (!reason) fail(400, 'Say why it’s being brought back.');
    await db('docs').where({ id: doc.id }).update({ archived_at: null, archived_on: null, archived_by: null, archive_reason: null });
    await audit(req, doc.dept_id, 'doc.unarchive', `doc:${doc.id}`, { title: doc.title, reason, was: { on: doc.archived_on, reason: doc.archive_reason } });
    res.json({ ok: true });
  }));
  app.put('/api/docs/:id/non-record', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!(acc.delete || acc.correct || req.user.is_admin)) fail(403, 'You need Delete and restore to mark a document Non-record.');
    const on = !!req.body.on, reason = str(req.body.reason, 1000);
    if (on && !reason) fail(400, 'Say why it isn’t a county record (a test document, a practice copy, brought in by mistake).');
    if (on && (await H.activeHolds(doc.id)).length) fail(409, 'This document is on legal hold.');
    await db('docs').where({ id: doc.id }).update(on ? { non_record: true, non_record_reason: reason, non_record_by: req.user.id, non_record_at: now() } : { non_record: false, non_record_reason: null, non_record_by: null, non_record_at: null });
    await audit(req, doc.dept_id, on ? 'doc.non_record' : 'doc.record', `doc:${doc.id}`, { title: doc.title, reason: reason || undefined });
    res.json({ ok: true });
  }));
  app.put('/api/docs/:id/retention', wrap(async (req, res) => {
    await mustRecords(req);
    const { doc } = await ctxDoc(req, req.params.id);
    const rid = req.body.rule_id ? Number(req.body.rule_id) : null, reason = str(req.body.reason, 1000);
    if (rid && !(await db('retention_rules').where({ id: rid, retired: false }).first())) fail(400, 'Pick a retention rule.');
    if (rid && !reason) fail(400, 'Say why this document follows a different rule from its type.');
    await db('docs').where({ id: doc.id }).update({ retention_rule_id: rid, retention_reason: rid ? reason : null });
    await audit(req, doc.dept_id, 'doc.retention', `doc:${doc.id}`, { title: doc.title, rule_id: rid, reason: reason || undefined });
    res.json({ ok: true, rule: await ruleFor({ ...doc, retention_rule_id: rid, retention_reason: reason }) });
  }));
  app.post('/api/docs/:id/holds', wrap(async (req, res) => {
    need(req);
    const S = await settings();
    if (!canHold(req.user, S)) fail(403, 'Only County Legal (the people named in records settings) and site admins place legal holds.');
    const doc = await H.getDoc(req.params.id, { deleted: true });
    const ref = str(req.body.ref, 120), reason = str(req.body.reason, 1000);
    if (H.practiceMap) await H.practiceMap();
    if (H.isPractice && H.isPractice(doc.dept_id)) fail(409, 'This is a practice document, not a county record, so it can’t be put on legal hold.');
    if (!ref) fail(400, 'Give County Legal’s reference for the hold.');
    const [id] = await db('legal_holds').insert({ doc_id: doc.id, ref, reason: reason || null, placed_by: req.user.id, placed_at: now() });
    await audit(req, doc.dept_id, 'doc.hold', `doc:${doc.id}`, { title: doc.title, ref, reason: reason || undefined });
    res.json({ ok: true, id });
  }));
  app.post('/api/holds/:id/lift', wrap(async (req, res) => {
    need(req);
    const S = await settings();
    if (!canHold(req.user, S)) fail(403, 'Only County Legal (the people named in records settings) and site admins lift legal holds.');
    const h = await db('legal_holds').where({ id: Number(req.params.id) }).first();
    if (!h || h.lifted_at) fail(404, 'That hold isn’t in place.');
    const note = str(req.body.note, 1000);
    if (!note) fail(400, 'Say why the hold is lifted (County Legal’s instruction).');
    await db('legal_holds').where({ id: h.id }).update({ lifted_at: now(), lifted_by: req.user.id, lift_note: note });
    const doc = await db('docs').where({ id: h.doc_id }).first();
    await audit(req, doc ? doc.dept_id : null, 'doc.hold_lift', `doc:${h.doc_id}`, { title: doc && doc.title, ref: h.ref, note });
    res.json({ ok: true });
  }));
}

module.exports = { mount, ruleText, TRIGGERS, ACTIONS };
