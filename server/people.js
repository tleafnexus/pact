'use strict';
// RM-21 people and access: the People panel of a document (document roles, shares, subject-matter
// experts), delegations, expert reviews and coverage, and the admin views. Permission decisions are
// made in access.js; this file only checks what docAccess() says.
const { db } = require('./db');
const { RANK, makeCtx, rankIn, docAccess, today, live, running, covers, J } = require('./access');
const N = require('./notify');

const ROLE_LABEL = { editor: 'editor', approver: 'approver', reader: 'read-only access', expert: 'subject-matter expert' };
const FLAG_TEXT = f => (!f ? null : f === 'inactive' ? 'Their account was turned off' : f.startsWith('left:') ? `They’re no longer in ${f.slice(5)}` : f);

module.exports = function mount(app, H) {
  const { wrap, need, fail, str, isDate, now, audit, ctxDoc, getDoc, names, docLink } = H;

  // The people of one document, with names. Groups show their name and size.
  async function peopleOf(doc) {
    const rows = await db('doc_people').where({ doc_id: doc.id }).orderBy('id');
    const nm = await names(rows.flatMap(r => [r.user_id, r.added_by]));
    const users = rows.some(r => r.user_id) ? await db('users').whereIn('id', rows.filter(r => r.user_id).map(r => r.user_id)).select('id', 'username', 'active') : [];
    const mem = await db('memberships').where({ dept_id: doc.dept_id }).select('user_id', 'role');
    const gs = rows.some(r => r.group_id) ? await db('pact_groups').whereIn('id', rows.filter(r => r.group_id).map(r => r.group_id)) : [];
    const gsize = {};
    if (gs.length) (await db('group_members').whereIn('group_id', gs.map(g => g.id))).forEach(m => { gsize[m.group_id] = (gsize[m.group_id] || 0) + 1; });
    const t = today();
    return rows.map(r => {
      const u = users.find(x => x.id === r.user_id), g = gs.find(x => x.id === r.group_id), m = mem.find(x => x.user_id === r.user_id);
      return { id: r.id, role: r.role, user_id: r.user_id, group_id: r.group_id, name: g ? g.name : nm[r.user_id] || '', username: u ? u.username : null, group_size: g ? gsize[g.id] || 0 : undefined,
        active: u ? !!u.active : true, dept_role: m ? m.role : null, subs: J(r.subs, null), restricted: !!r.restricted, ends_on: r.ends_on, lapsed: !live(r, t),
        cycle_months: r.cycle_months, next_due: r.next_due, note: r.note, added_by: nm[r.added_by] || '', added_at: r.added_at, flag: FLAG_TEXT(r.flag), flagged_at: r.flagged_at };
    });
  }
  H.peopleOf = peopleOf;

  // Who may manage a document's people: its approvers (their own right, not a delegation) and department admins.
  async function managed(req, id) {
    const x = await ctxDoc(req, id);
    if (!(x.acc.ownApprove || x.acc.manage)) fail(403, 'Only this document’s approvers and department admins can manage its people.');
    return x;
  }
  H.managed = managed;
  const subIds = async doc => {
    const c = JSON.parse(doc.draft);
    const ids = new Set(c.secs.flatMap(s => s.subs.map(u => u.id)));
    if (doc.published_version) { const v = await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version }).first(); JSON.parse(v.content).secs.forEach(s => s.subs.forEach(u => ids.add(u.id))); }
    return ids;
  };
  // Tell the person (or every member of the group) about a change to their place on a document.
  async function tell(row, actor, doc, title, body) {
    const ids = row.user_id ? [row.user_id] : (await db('group_members').where({ group_id: row.group_id }).select('user_id')).map(r => r.user_id);
    await N.notify(ids, { cat: 'access', kind: 'people.change', actor, doc_id: doc.id, link: docLink(doc.id), title, body: body || null });
  }
  H.tellPerson = tell;
  const whoLabel = async row => (row.user_id ? (await db('users').where({ id: row.user_id }).first() || {}).username : `group:${(await db('pact_groups').where({ id: row.group_id }).first() || {}).name}`);
  const partsText = subs => (subs && subs.length ? `${subs.length} subsection${subs.length > 1 ? 's' : ''}` : 'the whole document');

  // Validate and normalise an assignment from the People panel.
  async function cleanRow(doc, b, old) {
    const role = old ? old.role : b.role;
    if (!ROLE_LABEL[role]) fail(400, 'Choose editor, approver, read-only access or subject-matter expert.');
    const o = {};
    if (!old || b.user_id !== undefined || b.group_id !== undefined) {
      if (b.group_id) {
        if (role === 'expert') fail(400, 'A subject-matter expert is one person, not a group.');
        const g = await db('pact_groups').where({ id: Number(b.group_id) }).first();
        if (!g) fail(400, 'That group doesn’t exist.');
        o.group_id = g.id; o.user_id = null;
      } else {
        const u = await db('users').where({ id: Number(b.user_id), active: true }).first();
        if (!u) fail(400, 'Choose a person.');
        o.user_id = u.id; o.group_id = null;
      }
    }
    if (b.subs !== undefined) {
      const ids = await subIds(doc);
      const subs = Array.isArray(b.subs) ? [...new Set(b.subs.map(String))].filter(x => ids.has(x)) : null;
      if (role === 'expert' && !(subs && subs.length)) fail(400, 'Choose the sections or subsections they look after.');
      if (role === 'reader' && Array.isArray(b.subs) && !subs.length) fail(400, 'Choose at least one subsection, or share the whole document.');
      o.subs = role === 'editor' || role === 'approver' ? null : subs && subs.length ? JSON.stringify(subs) : null;
    }
    if (b.ends_on !== undefined) {
      if (b.ends_on && (!isDate(b.ends_on) || b.ends_on < today())) fail(400, 'The end date can’t be in the past.');
      o.ends_on = role === 'reader' ? b.ends_on || null : null;
    }
    if (b.restricted !== undefined) o.restricted = role === 'reader' && !!b.restricted;
    if (b.cycle_months !== undefined) {
      const m = b.cycle_months === null || b.cycle_months === '' ? null : parseInt(b.cycle_months, 10);
      if (m !== null && ![3, 6, 12, 24, 36, 60].includes(m)) fail(400, 'Pick a review cycle from the list.');
      o.cycle_months = role === 'expert' ? m : null;
    }
    if (b.next_due !== undefined) { if (b.next_due && !isDate(b.next_due)) fail(400, 'The first review date isn’t a date.'); if (role === 'expert') o.next_due = b.next_due || null; }
    if (b.note !== undefined) o.note = str(b.note, 1000) || null;
    return o;
  }

  app.get('/api/docs/:id/people', wrap(async (req, res) => {
    const { doc } = await managed(req, req.params.id);
    res.json(await H.panel(doc));
  }));
  // The whole panel: assignments, the approval chain and delegations that cover this document.
  H.panel = async doc => {
    const ds = (await db('delegations').whereNull('ended_at').andWhere('ends_on', '>=', today())).filter(d => covers(d, doc));
    const dnm = await names(ds.flatMap(d => [d.approver_id, d.delegate_id]));
    const out = [];
    for (const d of ds) { const p = await db('users').where({ id: d.approver_id }).first(); if (p && docAccess(await makeCtx(p, { noDelegation: true }), doc).approve) out.push({ id: d.id, approver: dnm[d.approver_id], delegate: dnm[d.delegate_id], starts_on: d.starts_on, ends_on: d.ends_on, scope: d.scope, running: running(d) }); }
    const chain = J(doc.chain, null), cn = chain ? await names(chain.steps) : {};
    return { people: await peopleOf(doc), chain: chain ? { mode: chain.mode, steps: chain.steps.map(id => ({ user_id: id, name: cn[id] || '' })) } : null, delegations: out, dept_id: doc.dept_id };
  };

  app.post('/api/docs/:id/people', wrap(async (req, res) => {
    const { doc } = await managed(req, req.params.id);
    const o = await cleanRow(doc, { subs: null, ...req.body }, null);
    const role = req.body.role;
    const dup = await db('doc_people').where({ doc_id: doc.id, role }).where(q => (o.user_id ? q.where({ user_id: o.user_id }) : q.where({ group_id: o.group_id }))).first();
    if (dup) fail(409, `They already have ${ROLE_LABEL[role]} on this document. Change that one instead.`);
    if (role === 'expert' && !o.next_due) o.next_due = await H.firstDue(doc, J(o.subs, []), o.cycle_months);
    const [id] = (await db('doc_people').insert({ doc_id: doc.id, role, ...o, added_by: req.user.id, added_at: now() }).returning('id')).map(r => r.id ?? r);
    const row = await db('doc_people').where({ id }).first();
    await audit(req, doc.dept_id, 'people.add', `doc:${doc.id}`, { who: await whoLabel(row), role, parts: J(row.subs, null) ? J(row.subs, []).length : 'all', ends_on: row.ends_on || undefined, restricted: row.restricted || undefined });
    const what = role === 'reader' ? `read-only access to ${partsText(J(row.subs, null))} of “${doc.title}”${row.ends_on ? ` until ${row.ends_on}` : ''}`
      : role === 'expert' ? `the subject-matter expert for ${partsText(J(row.subs, null))} of “${doc.title}”` : `${role === 'approver' ? 'an approver' : 'an editor'} of “${doc.title}”`;
    await tell(row, req.user.id, doc, `${req.user.name} made you ${role === 'reader' ? 'a reader with ' + what : what}`, row.note);
    res.json({ id });
  }));

  app.put('/api/doc-people/:pid', wrap(async (req, res) => {
    const row = await db('doc_people').where({ id: Number(req.params.pid) }).first();
    if (!row) fail(404, 'Not found.');
    const { doc } = await managed(req, row.doc_id);
    const o = await cleanRow(doc, req.body, row);
    const handed = (o.user_id !== undefined && o.user_id !== row.user_id) || (o.group_id !== undefined && o.group_id !== row.group_id);
    if (handed) {
      const dup = await db('doc_people').where({ doc_id: doc.id, role: row.role }).whereNot({ id: row.id }).where(q => (o.user_id ? q.where({ user_id: o.user_id }) : q.where({ group_id: o.group_id }))).first();
      if (dup) fail(409, `They already have ${ROLE_LABEL[row.role]} on this document.`);
      o.flag = null; o.flagged_at = null;
    }
    if (!Object.keys(o).length) return res.json({ ok: true });
    await db('doc_people').where({ id: row.id }).update(o);
    const next = await db('doc_people').where({ id: row.id }).first();
    await audit(req, doc.dept_id, handed ? 'people.handover' : 'people.change', `doc:${doc.id}`, { from: handed ? await whoLabel(row) : undefined, who: await whoLabel(next), role: row.role, ...o, subs: o.subs !== undefined ? J(o.subs, 'all') : undefined });
    if (handed) {
      await tell(row, req.user.id, doc, `${req.user.name} handed your ${ROLE_LABEL[row.role]} on “${doc.title}” to someone else`);
      await tell(next, req.user.id, doc, `${req.user.name} made you ${row.role === 'expert' ? `the subject-matter expert for ${partsText(J(next.subs, null))} of “${doc.title}”, taking over` : `${ROLE_LABEL[row.role] === 'read-only access' ? 'a reader of' : 'the ' + ROLE_LABEL[row.role] + ' of'} “${doc.title}”, taking over`}`, next.note);
    } else await tell(next, req.user.id, doc, `${req.user.name} changed your ${ROLE_LABEL[row.role]} on “${doc.title}”${next.ends_on && next.ends_on !== row.ends_on ? `: it now ends ${next.ends_on}` : ''}`);
    res.json({ ok: true });
  }));

  app.delete('/api/doc-people/:pid', wrap(async (req, res) => {
    const row = await db('doc_people').where({ id: Number(req.params.pid) }).first();
    if (!row) fail(404, 'Not found.');
    const { doc } = await managed(req, row.doc_id);
    await db('doc_people').where({ id: row.id }).del();
    await audit(req, doc.dept_id, 'people.remove', `doc:${doc.id}`, { who: await whoLabel(row), role: row.role });
    await tell(row, req.user.id, doc, `${req.user.name} removed your ${ROLE_LABEL[row.role]} on “${doc.title}”`);
    res.json({ ok: true });
  }));

  /* ----- approval chain (RM-21.3) -----
     steps: the approvers who must all approve, in order or in any order. They must already be
     approvers of the document (in the department or on the People panel). Changing the chain clears
     approvals already given, so nobody's approval is counted under a chain they didn't see. */
  app.put('/api/docs/:id/chain', wrap(async (req, res) => {
    const { doc } = await managed(req, req.params.id);
    const steps = (Array.isArray(req.body.steps) ? req.body.steps : []).map(Number).filter(Boolean);
    const mode = req.body.mode === 'order' ? 'order' : 'any';
    if (new Set(steps).size !== steps.length) fail(400, 'One person can hold only one place in the chain.');
    if (steps.length > 8) fail(400, 'An approval chain can have up to 8 approvers.');
    const us = [];
    for (const id of steps) {
      const u = await db('users').where({ id, active: true }).first();
      if (!u) fail(400, 'Someone in the chain doesn’t have an active account.');
      if (!docAccess(await makeCtx(u, { noDelegation: true }), doc).approve) fail(400, `${u.name} isn’t an approver of this document. Make them one first, in the department or above.`);
      us.push(u);
    }
    const old = J(doc.chain, null), chain = steps.length ? { mode, steps } : null;
    await db('docs').where({ id: doc.id }).update({ chain: chain ? JSON.stringify(chain) : null, approvals: null });
    await db('change_drafts').where({ doc_id: doc.id }).whereIn('state', ['editing', 'submitted']).update({ approvals: null });
    await audit(req, doc.dept_id, 'chain.set', `doc:${doc.id}`, chain ? { mode, steps: us.map(u => u.username) } : { removed: true });
    const before = old ? old.steps : [];
    for (const [i, u] of us.entries()) {
      if (before[i] === u.id && old.mode === mode) continue;
      await N.notify(u.id, { cat: 'access', kind: 'chain.member', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id),
        title: `${req.user.name} put you in the approval chain for “${doc.title}”: ${mode === 'order' ? `approver ${i + 1} of ${steps.length}, in order` : `one of ${steps.length} approvers, in any order`}` });
    }
    const gone = before.filter(id => !steps.includes(id));
    if (gone.length) await N.notify(gone, { cat: 'access', kind: 'chain.member', actor: req.user.id, doc_id: doc.id, link: docLink(doc.id), title: `${req.user.name} took you out of the approval chain for “${doc.title}”` });
    res.json({ ok: true });
  }));

  /* ----- flags (RM-21.1 note 6) -----
     A person turned off, or removed from a department, keeps their assignments; they're flagged to
     the approvers to hand to someone else. Nothing is deleted silently. */
  H.flagPerson = async (req, userId, kind, deptId) => {
    const u = await db('users').where({ id: userId }).first();
    let q = db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('doc_people.user_id', userId).whereNull('docs.deleted_at').whereNull('doc_people.flag');
    if (deptId) q = q.andWhere('docs.dept_id', deptId);
    const rows = await q.select('doc_people.id', 'doc_people.role', 'docs.id as doc_id', 'docs.title', 'docs.dept_id');
    if (deptId) { // a document role or share doesn't need department membership; expert and approver places do need looking at
      const dp = await db('departments').where({ id: deptId }).first();
      const flag = `left:${dp.code}`;
      const hit = rows.filter(r => r.role !== 'reader');
      if (hit.length) await db('doc_people').whereIn('id', hit.map(r => r.id)).update({ flag, flagged_at: now() });
      await tellApprovers(req, hit, u, `${u.name} is no longer in ${dp.code}`);
      // delegations into that department lose their footing too
      const ds = await db('delegations').whereNull('ended_at').whereNull('flag').where(q2 => q2.where({ delegate_id: userId }).orWhere({ approver_id: userId })).andWhere('ends_on', '>=', today());
      const hitD = ds.filter(d => d.scope === 'dept' ? d.dept_id === deptId : true);
      if (hitD.length) await db('delegations').whereIn('id', hitD.map(d => d.id)).update({ flag, flagged_at: now() });
      return hit.length;
    }
    if (rows.length) await db('doc_people').whereIn('id', rows.map(r => r.id)).update({ flag: kind, flagged_at: now() });
    const ds = await db('delegations').whereNull('ended_at').where(q2 => q2.where({ delegate_id: userId }).orWhere({ approver_id: userId })).andWhere('ends_on', '>=', today());
    if (ds.length) await db('delegations').whereIn('id', ds.map(d => d.id)).update({ flag: kind, flagged_at: now() });
    // chains that name them
    const chains = (await db('docs').whereNotNull('chain').whereNull('deleted_at').select('id', 'title', 'dept_id', 'chain')).filter(d => (J(d.chain, { steps: [] }).steps || []).includes(userId));
    await tellApprovers(req, [...rows, ...chains.map(d => ({ doc_id: d.id, title: d.title, dept_id: d.dept_id, role: 'chain' }))], u, `${u.name}’s account was turned off`);
    return rows.length;
  };
  H.unflagPerson = async (userId, kind, deptId) => {
    if (deptId) { const dp = await db('departments').where({ id: deptId }).first(); await db('doc_people').where({ user_id: userId, flag: `left:${dp.code}` }).update({ flag: null, flagged_at: null }); await db('delegations').where({ flag: `left:${dp.code}` }).where(q => q.where({ delegate_id: userId }).orWhere({ approver_id: userId })).update({ flag: null, flagged_at: null }); return; }
    await db('doc_people').where({ user_id: userId, flag: kind }).update({ flag: null, flagged_at: null });
    await db('delegations').where({ flag: kind }).where(q => q.where({ delegate_id: userId }).orWhere({ approver_id: userId })).update({ flag: null, flagged_at: null });
  };
  async function tellApprovers(req, rows, u, why) {
    const byDoc = {};
    rows.forEach(r => { (byDoc[r.doc_id] = byDoc[r.doc_id] || { ...r, roles: [] }).roles.push(r.role); });
    for (const d of Object.values(byDoc)) {
      const ids = (await N.docMembers({ id: d.doc_id, dept_id: d.dept_id }, 'approver')).filter(id => id !== u.id);
      const what = [...new Set(d.roles)].map(r => (r === 'chain' ? 'a place in its approval chain' : ROLE_LABEL[r])).join(', ');
      await N.notify(ids, { cat: 'access', kind: 'people.flag', actor: req.user.id, doc_id: d.doc_id, link: docLink(d.doc_id, 'people'), title: `${why}: hand their ${what} on “${d.title}” to someone else`, body: 'Open the document’s People panel to choose who takes over.' });
      await audit(req, d.dept_id, 'people.flag', `doc:${d.doc_id}`, { who: u.username, roles: d.roles, why });
    }
  }
};
module.exports.ROLE_LABEL = ROLE_LABEL;
