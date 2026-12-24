'use strict';
// RM-05 Union shop. PACT doesn't track collective bargaining agreements or decide what counts as a
// change in working conditions: for departments with represented employees it reminds, asks and keeps
// the answer.
//  - Unions are a site-wide list kept by site admins, so each is spelled one way everywhere. A union in
//    use can be renamed (records keep the name as it was) or retired, never deleted.
//  - A department's "Union shop" setting (off by default, its admins) picks the unions that represent
//    its employees, and can reword the reminder and the question to match each CBA's language.
//  - Publishing a full draft or change draft, and adopting a memo, asks the publisher the question; the
//    answer is kept with that version or memo and can't be edited, only corrected with a dated note.
//  - Union representatives (read-access holders the department marked as representing a union) can see
//    the records for what they can read, with a CSV, and can be told when something is published.
const { db } = require('./db');
const N = require('./notify');
const { J, makeCtx, docAccess, deptsWith, today } = require('./access');

const REMIND = 'Changes to working conditions require meet and confer with the union(s) before they take effect: {unions}.';
const QUESTION = 'Before this takes effect: did the changes need meet and confer with the union(s)?';
const KINDS = { met: 'Yes, we met and conferred', not_needed: 'Not needed: these changes don’t affect working conditions', not_yet: 'Not yet' };
const now = () => new Date().toISOString();
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const csvCell = v => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };
const uname = u => u.code ? `${u.name} (${u.code})` : u.name;

// A department's union shop setting, with its unions; null when it's off.
async function shopOf(deptId) {
  const d = await db('departments').where({ id: deptId }).first();
  if (!d || !d.union_shop || d.practice) return null; // RM-48: never for practice documents
  const ids = J(d.union_ids, []);
  const unions = ids.length ? await db('unions').whereIn('id', ids).orderBy('name') : [];
  return { on: true, unions: unions.map(u => ({ id: u.id, name: u.name, code: u.code, retired: !!u.retired })),
    remind: d.union_remind || REMIND, question: d.union_question || QUESTION, notify: !!d.union_notify };
}
const remindText = s => s.remind.replace('{unions}', s.unions.filter(u => !u.retired).map(uname).join('; ') || 'none chosen');

// Union representatives for a department: people with current read access marked as representing a union.
async function repsOf(deptId) {
  return db('grants').join('users', 'users.id', 'grants.user_id').where({ 'grants.dept_id': deptId, revoked: false, 'users.active': true })
    .whereNotNull('grants.union_id').andWhere('grants.expires_on', '>=', today()).select('users.id', 'users.name', 'grants.union_id', 'grants.id as grant_id');
}

function mount(app, H) {
  const { wrap, need, fail, str, audit, ctxDoc, getDoc, mustAdmin, docLink } = H;
  const siteAdmin = req => { need(req); if (!req.user.is_admin) fail(403, 'Only site admins can change the list of unions.'); };

  /* ----- the site-wide list (RM-05.1) ----- */
  app.get('/api/unions', wrap(async (req, res) => { need(req); res.json(await db('unions').orderBy('retired').orderBy('name')); }));
  app.post('/api/admin/unions', wrap(async (req, res) => {
    siteAdmin(req);
    const name = str(req.body.name, 120), code = str(req.body.code, 30);
    if (!name) fail(400, 'Give the union a name.');
    if (await db('unions').whereRaw('lower(name) = ?', [name.toLowerCase()]).first()) fail(409, 'There’s already a union by that name.');
    const [id] = await db('unions').insert({ name, code: code || null, retired: false, created_at: now() });
    await audit(req, null, 'union.add', `union:${id}`, { name, code });
    res.json({ ok: true, id });
  }));
  app.put('/api/admin/unions/:id', wrap(async (req, res) => {
    siteAdmin(req);
    const u = await db('unions').where({ id: Number(req.params.id) }).first();
    if (!u) fail(404, 'That union is gone.');
    const name = req.body.name !== undefined ? str(req.body.name, 120) : u.name, code = req.body.code !== undefined ? (str(req.body.code, 30) || null) : u.code;
    if (!name) fail(400, 'Give the union a name.');
    const retired = req.body.retired !== undefined ? !!req.body.retired : !!u.retired;
    await db('unions').where({ id: u.id }).update({ name, code, retired });
    await audit(req, null, retired !== !!u.retired ? (retired ? 'union.retire' : 'union.restore') : 'union.rename', `union:${u.id}`, { from: uname(u), to: uname({ name, code }) });
    res.json({ ok: true });
  }));

  // Site admins: every department with its unions, and assigning a union's departments in one go.
  app.get('/api/admin/dept-unions', wrap(async (req, res) => {
    siteAdmin(req);
    res.json((await db('departments').orderBy('code')).map(d => ({ id: d.id, code: d.code, name: d.name, on: !!d.union_shop, union_ids: J(d.union_ids, []), retired: d.retired_at ? { at: d.retired_at, reason: d.retire_reason || '' } : null })));
  }));
  app.put('/api/admin/unions/:id/depts', wrap(async (req, res) => {
    siteAdmin(req);
    const u = await db('unions').where({ id: Number(req.params.id) }).first();
    if (!u) fail(404, 'That union is gone.');
    const want = new Set((req.body.dept_ids || []).map(Number));
    const changed = [];
    for (const d of await db('departments')) {
      const ids = J(d.union_ids, []), has = ids.includes(u.id);
      if (has === want.has(d.id)) continue;
      const next = has ? ids.filter(x => x !== u.id) : [...ids, u.id];
      // a department left with no unions can't keep the union shop reminders on
      await db('departments').where({ id: d.id }).update({ union_ids: JSON.stringify(next), union_shop: d.union_shop && next.length > 0 });
      changed.push(`${has ? '-' : '+'}${d.code}`);
    }
    if (changed.length) await audit(req, null, 'union.depts', `union:${u.id}`, { union: uname(u), changes: changed });
    res.json({ ok: true, changed: changed.length });
  }));

  /* ----- a department's setting ----- */
  app.get('/api/depts/:did/union', wrap(async (req, res) => {
    const did = Number(req.params.did);
    await mustAdmin(req, did);
    const d = await db('departments').where({ id: did }).first();
    const holders = await db('grants').join('users', 'users.id', 'grants.user_id').where({ 'grants.dept_id': did, revoked: false })
      .andWhere('grants.expires_on', '>=', today()).select('grants.id', 'users.name', 'grants.expires_on', 'grants.union_id').orderBy('users.name');
    res.json({ on: !!d.union_shop, union_ids: J(d.union_ids, []), remind: d.union_remind || '', question: d.union_question || '', notify: !!d.union_notify,
      default_remind: REMIND, default_question: QUESTION, holders });
  }));
  app.put('/api/depts/:did/union', wrap(async (req, res) => {
    const did = Number(req.params.did);
    await mustAdmin(req, did);
    const b = req.body || {};
    const d = await db('departments').where({ id: did }).first();
    const known = new Set((await db('unions').select('id')).map(u => u.id));
    // only what's sent changes, so a site admin can assign unions without touching the wording
    const ids = b.union_ids !== undefined ? [...new Set((b.union_ids || []).map(Number))].filter(id => known.has(id)) : J(d.union_ids, []);
    const on = b.on !== undefined ? !!b.on : !!d.union_shop;
    if (on && !ids.length) fail(400, 'Choose at least one union that represents this department’s employees.');
    const up = { union_shop: on, union_ids: JSON.stringify(ids) };
    if (b.remind !== undefined) { const remind = str(b.remind, 600); if (remind && !remind.includes('{unions}')) fail(400, 'Keep {unions} in the reminder; PACT puts the union names there.'); up.union_remind = remind || null; }
    if (b.question !== undefined) up.union_question = str(b.question, 600) || null;
    if (b.notify !== undefined) up.union_notify = !!b.notify;
    await db('departments').where({ id: did }).update(up);
    // which read-access holders are union representatives, and for which union
    for (const g of Array.isArray(b.reps) ? b.reps : []) {
      const uid = g.union_id ? Number(g.union_id) : null;
      if (uid && !known.has(uid)) continue;
      await db('grants').where({ id: Number(g.id), dept_id: did }).update({ union_id: uid });
    }
    await audit(req, did, 'dept.union_shop', `dept:${did}`, { on, unions: ids.length, notify: up.union_notify });
    res.json({ ok: true });
  }));

  H.unionShop = async (deptId) => { const s = await shopOf(deptId); return s ? { ...s, remind: remindText(s) } : null; };

  // RM-05.3: check the answer before anything is published; null when the department isn't a union shop.
  H.laborCheck = async (req, doc) => {
    const s = await shopOf(doc.dept_id);
    if (!s) return null;
    const a = req.body && req.body.labor;
    if (!a || !KINDS[a.kind]) fail(400, 'This department is a union shop: answer the meet and confer question before publishing.');
    if (a.confirm !== true) fail(400, 'Confirm the meet and confer answer is accurate.');
    const out = { kind: a.kind, unions: [], dates: [], notes: str(a.notes, 2000), reason: str(a.reason, 2000), file: null };
    if (a.kind === 'met') {
      const mine = new Map(s.unions.map(u => [u.id, u]));
      out.unions = [...new Set((a.union_ids || []).map(Number))].filter(id => mine.has(id)).map(id => ({ id, name: mine.get(id).name, code: mine.get(id).code }));
      if (!out.unions.length) fail(400, 'Choose which union(s) you met and conferred with.');
      out.dates = [...new Set((a.dates || []).filter(isDate))].sort();
      if (!out.dates.length) fail(400, 'Give the date(s) you met and conferred.');
      if (out.dates.some(d => d > today())) fail(400, 'Meet and confer dates can’t be in the future.');
      out.reason = '';
    } else if (!out.reason) fail(400, a.kind === 'not_yet' ? 'Say why it’s taking effect before meet and confer (for example a legal or emergency requirement).' : 'Say why these changes don’t affect working conditions.');
    if (a.file && a.file.id) {
      const f = await db('files').where({ id: String(a.file.id), doc_id: doc.id }).first();
      if (f) out.file = { id: f.id, name: f.name };
    }
    return out;
  };

  // RM-05.4: keep the answer with the version or memo; it can't be edited afterwards.
  H.laborRecord = async (req, doc, where, ans) => {
    if (!ans) return null;
    const act = req.act;
    const [id] = await db('labor_records').insert({ doc_id: doc.id, dept_id: doc.dept_id, version: where.version || null, memo_id: where.memo_id || null, memo_no: where.memo_no || null,
      kind: ans.kind, unions: JSON.stringify(ans.unions), dates: JSON.stringify(ans.dates), notes: ans.notes || null, reason: ans.reason || null, file_id: ans.file ? ans.file.id : null, file_name: ans.file ? ans.file.name : null,
      by_id: req.user.id, by_name: req.user.name, for_name: act && act.for ? act.for.name : null, at: now() });
    await audit(req, doc.dept_id, 'labor.answer', `doc:${doc.id}`, { version: where.version, memo: where.memo_no, answer: KINDS[ans.kind], unions: ans.unions.map(uname), dates: ans.dates });
    // RM-05.6: optionally tell the union representatives
    const s = await shopOf(doc.dept_id);
    if (s && s.notify) {
      const reps = (await repsOf(doc.dept_id)).map(r => r.id).filter(i => i !== req.user.id);
      const what = where.memo_no ? `Memo ${where.memo_no} was adopted into` : 'A new version of';
      if (reps.length) await N.notify(reps, { cat: 'following', kind: 'labor.published', actor: req.user.id, doc_id: doc.id, link: `${docLink(doc.id)}-labor`,
        title: `${what} “${doc.title}”${where.memo_no ? '' : ' was published'}. Its labor relations record: ${KINDS[ans.kind]}.` });
    }
    return id;
  };

  // Who may see the records: the document's own people, and the department's union representatives.
  async function canSee(req, doc, acc) {
    if (acc.practice) return false; // RM-48: no labor record for practice documents
    if (acc.member || acc.docRole || acc.approve) return true;
    if (!acc.readPublished) return false;
    return (await repsOf(doc.dept_id)).some(r => r.id === req.user.id);
  }
  H.laborCan = canSee;
  H.laborFileOk = async (req, doc, acc, fid) => !!(await db('labor_records').where({ doc_id: doc.id, file_id: fid }).first()) && canSee(req, doc, acc);

  async function recordsFor(doc, acc) {
    const max = acc.member ? doc.latest_version || 0 : doc.published_version || 0;
    const rows = await db('labor_records').where({ doc_id: doc.id }).orderBy('id', 'desc');
    const notes = rows.length ? await db('labor_notes').whereIn('record_id', rows.map(r => r.id)).orderBy('id') : [];
    const vs = await db('doc_versions').where({ doc_id: doc.id }).select('version', 'edition', 'change_no', 'title');
    return rows.filter(r => !r.version || r.version <= max).map(r => {
      const v = r.version && vs.find(x => x.version === r.version);
      return { id: r.id, version: r.version, label: v ? H.enumLabel(v.edition || 1, v.change_no || 0) : null, memo_no: r.memo_no, kind: r.kind, answer: KINDS[r.kind],
        unions: J(r.unions, []).map(uname), dates: J(r.dates, []), notes: r.notes, reason: r.reason, file: r.file_id ? { id: r.file_id, name: r.file_name } : null,
        by: r.for_name ? `${r.by_name} for ${r.for_name}` : r.by_name, at: r.at, corrections: notes.filter(n => n.record_id === r.id).map(n => ({ text: n.text, by: n.by_name, at: n.at })) };
    });
  }

  // RM-05.5: the Labor relations record list for a document, and its CSV.
  app.get('/api/docs/:id/labor', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!(await canSee(req, doc, acc))) fail(403, 'Labor relations records are for the department and its union representatives.');
    res.json({ shop: await H.unionShop(doc.dept_id), records: await recordsFor(doc, acc), can_note: !!acc.approve });
  }));
  app.get('/api/docs/:id/labor.csv', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!(await canSee(req, doc, acc))) fail(403, 'Labor relations records are for the department and its union representatives.');
    const rows = [['Document', 'Version or memo', 'Answer', 'Unions', 'Dates', 'Notes or reason', 'Attachment', 'Answered by', 'Answered at', 'Corrections']];
    for (const r of await recordsFor(doc, acc)) rows.push([doc.title, r.memo_no ? `Memo ${r.memo_no}` : r.label, r.answer, r.unions.join('; '), r.dates.join('; '), r.notes || r.reason || '', r.file ? r.file.name : '', r.by, r.at, r.corrections.map(c => `${c.at.slice(0, 10)} ${c.by}: ${c.text}`).join(' | ')]);
    await audit(req, doc.dept_id, 'labor.export', `doc:${doc.id}`, { rows: rows.length - 1 });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${String(doc.title).replace(/[^\w .-]+/g, '').slice(0, 80)} labor relations record ${today()}.csv"`);
    res.send('\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n'));
  }));
  // A correction is a dated note beside the record, never in place of it.
  app.post('/api/labor/:rid/notes', wrap(async (req, res) => {
    const u = need(req);
    const r = await db('labor_records').where({ id: Number(req.params.rid) }).first();
    if (!r) fail(404, 'That record is gone.');
    const { doc, acc } = await ctxDoc(req, r.doc_id);
    if (!acc.approve) fail(403, 'Only the document’s approvers can add a correction to its labor relations record.');
    const text = str(req.body.text, 2000);
    if (text.length < 3) fail(400, 'Write the correction.');
    await db('labor_notes').insert({ record_id: r.id, text, by_id: u.id, by_name: req.act && req.act.for ? `${u.name} for ${req.act.for.name}` : u.name, at: now() });
    await audit(req, doc.dept_id, 'labor.correct', `doc:${doc.id}`, { version: r.version, memo: r.memo_no, text });
    res.json({ ok: true });
  }));
}

module.exports = { mount, shopOf, repsOf, KINDS, REMIND, QUESTION };
