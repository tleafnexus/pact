'use strict';
// RM-39.6 Amendments to agreements (MOUs, side letters): shown the way memos are on SOPs, with a tag
// beside each article they amend and their text opening in place, and listed together on the
// agreement. Unlike memos they're a permanent part of the agreement: no adopt, extend or rescind; they
// end only if the amendment itself has an end date. Read-only, kept with their signed copy, and fixed
// through transcription corrections (recorded like an article's). A new agreement can replace an old
// one: the old one is archived (RM-32) and stays reachable, each pointing to the other.
const crypto = require('crypto');
const { db } = require('./db');
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const now = () => new Date().toISOString();
const nid = () => crypto.randomBytes(6).toString('base64').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8).padEnd(8, 'x');
const KINDS = ['MOU', 'Side letter', 'Amendment'];
const paras = t => String(t || '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc } = H;
  const agr = async (req, id, correct = true) => {
    const { doc, acc } = await ctxDoc(req, id);
    if (doc.type !== 'agreement') fail(404, 'That isn’t an agreement.');
    if (correct && !acc.correct) fail(403, 'Only people with Correct reference documents can do that.');
    return { doc, acc };
  };
  const out = r => ({ id: r.id, title: r.title, kind: r.kind, signed_on: r.signed_on, effective_on: r.effective_on, ends_on: r.ends_on, articles: J(r.articles, []),
    paras: J(r.paras, []), signed_file: r.signed_file, by: r.created_name, at: r.created_at });
  // what the agreement view shows: its amendments, and what it replaces or was replaced by
  const orig = H.agreementInfo;
  H.agreementInfo = async (req, doc, acc) => {
    const r = await orig(req, doc, acc);
    if (!r) return r;
    r.amendments = (await db('agr_amendments').where({ doc_id: doc.id }).whereNull('removed_at').orderBy('effective_on')).map(out);
    const link = async id => { if (!id) return null; const d = await db('docs').where({ id }).first(); return d ? { id: d.id, title: d.title, archived: !!d.archived_at } : null; };
    r.replaces = await link(doc.agr_replaces); r.replaced_by = await link(doc.agr_replaced_by);
    return r;
  };
  async function check(doc, b) {
    const o = {};
    const title = str(b.title, 120); if (!title) fail(400, 'Give the amendment its name, for example “MOU 2025-03”.'); o.title = title;
    o.kind = KINDS.includes(b.kind) ? b.kind : 'MOU';
    for (const k of ['signed_on', 'effective_on', 'ends_on']) { if (b[k] && !isDate(b[k])) fail(400, 'Dates are written like 2026-07-01.'); o[k] = b[k] || null; }
    if (!o.effective_on) o.effective_on = o.signed_on;
    if (!o.effective_on) fail(400, 'Give the date it was signed or takes effect.');
    if (o.ends_on && o.ends_on < o.effective_on) fail(400, 'It ends before it takes effect.');
    const c = J((await db('doc_versions').where({ doc_id: doc.id, version: doc.latest_version || doc.published_version }).first() || {}).content, { secs: [] });
    const ids = (Array.isArray(b.articles) ? b.articles : []).map(String).filter(id => c.secs.some(s => s.id === id));
    if (!ids.length) fail(400, 'Choose the articles it amends.');
    o.articles = JSON.stringify(ids);
    if (b.signed_file !== undefined && b.signed_file) {
      const f = await db('files').where({ id: String(b.signed_file), doc_id: doc.id }).first();
      if (!f || f.mime !== 'application/pdf') fail(400, 'Attach the signed amendment as a PDF.');
      o.signed_file = f.id;
    }
    return o;
  }
  app.post('/api/agreements/:id/amendments', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const o = await check(doc, req.body || {});
    const P = paras(req.body.text).map(t => ({ id: nid(), text: t.slice(0, 20000) }));
    if (!P.length) fail(400, 'Paste the amendment’s text, as signed.');
    const [id] = (await db('agr_amendments').insert({ doc_id: doc.id, ...o, paras: JSON.stringify(P), created_by: req.user.id, created_name: req.user.name, created_at: now() })).map(r => r.id ?? r);
    await audit(req, doc.dept_id, 'agreement.amendment', `doc:${doc.id}`, { amendment: id, title: o.title, articles: J(o.articles, []).length });
    res.json({ id });
  }));
  // Changing the details; the text is fixed only through transcription corrections, each recorded.
  app.put('/api/agreements/:id/amendments/:aid', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const a = await db('agr_amendments').where({ id: Number(req.params.aid), doc_id: doc.id }).whereNull('removed_at').first();
    if (!a) fail(404, 'That amendment isn’t on this agreement.');
    const b = req.body || {}, up = await check(doc, { ...out(a), ...b });
    const P = J(a.paras, []), changes = [];
    if (Array.isArray(b.paras)) for (const x of b.paras) {
      const p = P.find(q => q.id === String(x.id)); if (!p || typeof x.text !== 'string' || x.text === p.text) continue;
      if (!x.text.trim()) fail(400, 'A paragraph can’t be empty.');
      changes.push({ old: p.text, text: x.text.slice(0, 20000), id: p.id }); p.text = x.text.slice(0, 20000);
    }
    if (changes.length) {
      const page = Number(b.page) > 0 ? Math.floor(Number(b.page)) : null, at = now();
      for (const c of changes) await db('agr_corrections').insert({ doc_id: doc.id, sec_id: `amendment:${a.id}`, node_id: c.id, page, old_text: c.old, new_text: c.text, by_id: req.user.id, by_name: req.user.name, at });
      up.paras = JSON.stringify(P);
    }
    await db('agr_amendments').where({ id: a.id }).update(up);
    await audit(req, doc.dept_id, changes.length ? 'agreement.correct' : 'agreement.amendment_edit', `doc:${doc.id}`, { amendment: a.id, title: up.title, corrections: changes.length || undefined });
    res.json({ ok: true, corrected: changes.length });
  }));
  // Only for an amendment entered by mistake (an amendment that ends has an end date instead).
  app.delete('/api/agreements/:id/amendments/:aid', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const a = await db('agr_amendments').where({ id: Number(req.params.aid), doc_id: doc.id }).whereNull('removed_at').first();
    if (!a) fail(404, 'That amendment isn’t on this agreement.');
    const why = str(req.body && req.body.reason, 500); if (!why) fail(400, 'Say why it’s being taken off (for example, entered on the wrong agreement).');
    await db('agr_amendments').where({ id: a.id }).update({ removed_at: now(), removed_by: req.user.name, removed_reason: why });
    await audit(req, doc.dept_id, 'agreement.amendment_remove', `doc:${doc.id}`, { amendment: a.id, title: a.title, reason: why });
    res.json({ ok: true });
  }));

  // A new agreement replacing an old one: the old one is archived and points to the new.
  H.agreementReplaces = async (req, newId, oldId) => {
    const old = await db('docs').where({ id: Number(oldId) }).first();
    if (!old || old.type !== 'agreement' || old.deleted_at) fail(400, 'Choose the agreement this one replaces.');
    const { acc } = await ctxDoc(req, old.id);
    if (!acc.correct) fail(403, 'You need Correct reference documents for the agreement it replaces.');
    const nu = await db('docs').where({ id: newId }).first(), at = now();
    await db('docs').where({ id: newId }).update({ agr_replaces: old.id });
    await db('docs').where({ id: old.id }).update({ agr_replaced_by: newId, ...(old.archived_at ? {} : { archived_at: at, archived_on: at.slice(0, 10), archived_by: req.user.id, archive_reason: `Replaced by “${nu.title}”` }) });
    await audit(req, old.dept_id, 'agreement.replaced', `doc:${old.id}`, { by: newId, title: nu.title });
  };
}
module.exports = { mount, paras };
