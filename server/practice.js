'use strict';
// RM-48 Practice departments: departments for learning PACT. Everything in one is sample and test
// material (a non-record under RM10 II.C), so people can try every step with nothing official
// resulting. Practice documents are seen only by people with a role in that department (their own,
// a group's, or one mirrored from a real department), never pull in anyone else, never count as
// records, can't be put on legal hold, and carry a Practice banner and a printed watermark.
const { db } = require('./db');

let P = null;
// practice department id -> { id, practice_of, practice_clean_days }
async function practiceMap() {
  if (!P) P = new Map((await db('departments').where({ practice: true }).select('id', 'code', 'practice_of', 'practice_clean_days')).map(d => [d.id, d]));
  return P;
}
const practiceChanged = () => { P = null; };
// Synchronous check, for code that can't wait; the map is loaded at the start of every request.
const isPractice = id => !!(P && P.has(Number(id)));
const now = () => new Date().toISOString();
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };

// Drop department-only parts: practice members may not be allowed to see them, and things like
// staff phone numbers don't belong in training material.
function withoutRestricted(c) {
  let dropped = 0;
  c.secs = (c.secs || []).filter(s => { if (s.restricted) { dropped += s.subs.length; return false; } return true; });
  c.secs.forEach(s => { s.subs = s.subs.filter(u => { if (u.restricted) { dropped++; return false; } return true; }); });
  return dropped;
}

function mount(app, H) {
  const { wrap, need, fail, str, audit, getDoc, ctxDoc } = H;
  const { makeCtx, can } = require('./access');
  H.practiceMap = practiceMap;
  H.isPractice = isPractice;

  // A site admin marks a department Practice, mirrors a real department's roles, sets clean-up.
  app.put('/api/admin/depts/:did/practice', wrap(async (req, res) => {
    need(req); if (!req.user.is_admin) fail(403, 'Only site admins can set up practice departments.');
    const d = await db('departments').where({ id: Number(req.params.did) }).first();
    if (!d) fail(404, 'Department not found.');
    const on = !!req.body.practice;
    const docs = (await db('docs').where({ dept_id: d.id }).count({ n: '*' }))[0].n;
    if (on && !d.practice && docs) fail(409, `${d.code} already has ${docs} document${docs > 1 ? 's' : ''}. Only a new or empty department can become a practice department, so real documents never stop being records. Add a new department for practice instead.`);
    if (!on && d.practice && docs) fail(409, `Reset ${d.code} first: its ${docs} practice document${docs > 1 ? 's' : ''} must not become real ones. Use “Copy to a real department” for anything worth keeping.`);
    let of = null, days = null;
    if (on) {
      if (req.body.practice_of) {
        const m = await db('departments').where({ id: Number(req.body.practice_of) }).first();
        if (!m || m.practice || m.id === d.id) fail(400, 'Mirror a real department.');
        of = m.id;
      }
      if (req.body.clean_days !== undefined && req.body.clean_days !== null && req.body.clean_days !== '') {
        days = Number(req.body.clean_days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) fail(400, 'Give the days as a whole number from 1 to 3650, or leave it empty to keep documents until a reset.');
      }
    }
    await db('departments').where({ id: d.id }).update({ practice: on, practice_of: of, practice_clean_days: days, union_shop: on ? false : d.union_shop });
    practiceChanged();
    await audit(req, d.id, on ? 'dept.practice' : 'dept.practice_off', `dept:${d.id}`, { mirror: of || undefined, clean_days: days || undefined });
    res.json({ ok: true });
  }));

  // Reset: remove every document in a practice department in one step (between classes, say).
  app.post('/api/admin/depts/:did/practice/reset', wrap(async (req, res) => {
    need(req);
    const d = await db('departments').where({ id: Number(req.params.did) }).first();
    if (!d) fail(404, 'Department not found.');
    const ctx = await makeCtx(req.user);
    if (!req.user.is_admin && !can(ctx, d.id, 'delete')) fail(403, 'Only site admins and people who can delete documents there can reset it.');
    if (!d.practice) fail(409, 'Only a practice department can be reset.');
    if (String(req.body.confirm || '').trim().toUpperCase() !== d.code.toUpperCase()) fail(400, `Type ${d.code} to confirm.`);
    const docs = await db('docs').where({ dept_id: d.id });
    for (const x of docs) await H.purgeDoc(x, req);
    await audit(req, d.id, 'dept.practice_reset', `dept:${d.id}`, { documents: docs.length });
    res.json({ ok: true, removed: docs.length });
  }));

  // Make a practice copy of a real document: its current published text (department-only parts left
  // out) as version 1 of a new document in a practice department, and its approval chain's shape.
  app.post('/api/docs/:id/practice-copy', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!doc.published_version || !acc.readPublished) fail(409, 'Only a published document you can read can be copied for practice.');
    if (doc.type === 'agreement') fail(400, 'Agreements are reference documents; there’s nothing to practice on them.');
    if (isPractice(doc.dept_id)) fail(400, 'This is already a practice document.');
    const PM = await practiceMap(), to = PM.get(Number(req.body.dept_id));
    if (!to) fail(400, 'Choose a practice department.');
    const ctx = await makeCtx(req.user);
    if (!can(ctx, to.id, 'edit')) fail(403, `You need to be an editor in ${to.code} to copy documents into it.`);
    const v = await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version }).first();
    const content = J(v.content, {});
    delete content.defsShared; delete content.defsSuggest; delete content.memos;
    const dropped = withoutRestricted(content);
    // the approval chain's shape: people who can approve in the practice department stay; anyone else
    // is replaced by the person making the copy if they can approve there, and otherwise left out
    const chain = J(doc.chain, null);
    let practiceChain = null, replaced = 0;
    if (chain && Array.isArray(chain.steps) && chain.steps.length) {
      const steps = [];
      for (const uid of chain.steps) {
        const u = await db('users').where({ id: uid, active: true }).first();
        const ok = u && can(await makeCtx(u), to.id, 'approve');
        if (ok) steps.push(uid); else { replaced++; if (can(ctx, to.id, 'approve') && !steps.includes(req.user.id)) steps.push(req.user.id); }
      }
      if (steps.length) practiceChain = { mode: chain.mode, steps };
    }
    let id;
    await db.transaction(async trx => {
      id = await H.createDoc(trx, { userId: req.user.id, deptId: to.id, title: doc.title, type: doc.type, visibility: 'department', content });
      const next = JSON.parse(JSON.stringify(content));
      next.secs.forEach(s => s.subs.forEach(u => { delete u.note; delete u.rw; }));
      await trx('doc_versions').insert({ doc_id: id, version: 1, content: JSON.stringify(content), note: `Practice copy of “${doc.title}” as published (version ${doc.published_version}).`, published_by: req.user.id, published_at: now(),
        effective_on: v.effective_on || null, edition: 1, change_no: 0, changed: 0, title: 'Practice copy' });
      await trx('docs').where({ id }).update({ draft: JSON.stringify(next), published_version: 1, header: doc.header, chain: practiceChain ? JSON.stringify(practiceChain) : null });
    });
    await audit(req, to.id, 'doc.practice_copy', `doc:${id}`, { from: doc.id, title: doc.title, dropped: dropped || undefined, chain_replaced: replaced || undefined });
    res.json({ id, dropped, replaced, chain: !!practiceChain });
  }));

  // Copy to a real department: the practice draft becomes a fresh draft that goes through real
  // approval. No sign-offs, versions, approvals or acknowledgments come along.
  app.post('/api/docs/:id/copy-to-real', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!isPractice(doc.dept_id)) fail(400, 'This is already a real document.');
    if (!acc.readDraft) fail(403, 'You need editor access to the practice document.');
    const deptId = Number(req.body.dept_id), PM = await practiceMap();
    const d = await db('departments').where({ id: deptId }).whereNull('retired_at').first();
    if (!d || PM.has(deptId)) fail(400, 'Choose a real department.');
    const ctx = await makeCtx(req.user);
    if (!can(ctx, deptId, 'edit')) fail(403, `You need to be an editor in ${d.code} to start a document there.`);
    const content = J(doc.draft, {});
    delete content.defsShared;
    (content.secs || []).forEach(s => s.subs.forEach(u => { delete u.by; delete u.date; delete u.rw; }));
    const T = await H.docType(doc.type, deptId);
    let id;
    await db.transaction(async trx => { id = await H.createDoc(trx, { userId: req.user.id, deptId, title: str(req.body.title, 300) || doc.title, type: T ? T.key : 'sop', visibility: T && T.visibility || 'all', content }); });
    await audit(req, deptId, 'doc.from_practice', `doc:${id}`, { from: doc.id, from_dept: doc.dept_id, title: doc.title });
    res.json({ id });
  }));

  // Optional clean-up: documents untouched for the chosen number of days. Runs with the bin clean-up.
  H.practiceTick = async () => {
    practiceChanged();
    let n = 0;
    for (const d of (await practiceMap()).values()) {
      if (!d.practice_clean_days) continue;
      const cut = new Date(Date.now() - d.practice_clean_days * 864e5).toISOString();
      for (const x of await db('docs').where({ dept_id: d.id }).andWhere('updated_at', '<', cut)) { await H.purgeDoc(x, null); n++; }
    }
    return n;
  };
}

module.exports = { mount, practiceMap, practiceChanged, isPractice, withoutRestricted };
