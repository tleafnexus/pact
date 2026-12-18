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
    const rv = rows.some(r => r.role === 'expert') ? await H.subReviewed(doc) : null;
    const L = rv && rv.content ? require('./changes').labels(rv.content) : null;
    return rows.map(r => {
      const u = users.find(x => x.id === r.user_id), g = gs.find(x => x.id === r.group_id), m = mem.find(x => x.user_id === r.user_id);
      return { id: r.id, role: r.role, user_id: r.user_id, group_id: r.group_id, name: g ? g.name : nm[r.user_id] || '', username: u ? u.username : null, group_size: g ? gsize[g.id] || 0 : undefined,
        active: u ? !!u.active : true, dept_role: m ? m.role : null, subs: J(r.subs, null), restricted: !!r.restricted, ends_on: r.ends_on, lapsed: !live(r, t),
        cycle_months: r.cycle_months, next_due: r.next_due, note: r.note,
        ...(r.role === 'expert' ? { cycle: cycleOf(r, doc), labels: L ? J(r.subs, []).map(id => (L.get(id) || {}).label).filter(Boolean) : [], last_reviewed: rv ? J(r.subs, []).map(id => rv.map.get(id)).filter(Boolean).sort()[0] || null : null,
          overdue: !!(r.next_due && r.next_due < t) } : {}), added_by: nm[r.added_by] || '', added_at: r.added_at, flag: FLAG_TEXT(r.flag), flagged_at: r.flagged_at };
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
    if (row.role === 'expert' && (o.subs !== undefined || o.cycle_months !== undefined) && req.body.next_due === undefined)
      o.next_due = await H.firstDue(doc, J(o.subs !== undefined ? o.subs : row.subs, []), o.cycle_months !== undefined ? o.cycle_months : row.cycle_months);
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

  /* ----- subject-matter experts (RM-21.5 to 21.7) ----- */
  // When each subsection of the published text was last reviewed: the start of the current edition
  // (a full review covers everything), its own approval date if later, or an expert's review if later.
  H.subReviewed = async doc => {
    if (!doc.published_version) return { start: null, map: new Map(), content: null };
    const dates = await H.docDates(doc, doc.published_version);
    const start = dates ? dates.last_reviewed : null;
    const content = JSON.parse((await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version }).first()).content);
    const sr = await db('sub_reviews').where({ doc_id: doc.id });
    const map = new Map();
    content.secs.forEach(sec => sec.subs.forEach(u => {
      let d = start || '';
      if (u.date && u.date > d) d = u.date;
      sr.filter(r => r.sub === u.id).forEach(r => { if (r.reviewed_on > d) d = r.reviewed_on; });
      map.set(u.id, d || null);
    }));
    return { start, map, content, sr };
  };
  const cycleOf = (row, doc) => row.cycle_months || doc.review_months || 12;
  // The first review for a new expert: a cycle after their parts were last reviewed, or today if that's past.
  H.firstDue = async (doc, subs, cycle) => {
    const { map } = await H.subReviewed(doc);
    const ds = subs.map(id => map.get(id)).filter(Boolean).sort();
    const due = ds.length ? H.addMonths(ds[0], cycle || doc.review_months || 12) : today();
    return due < today() ? today() : due;
  };

  /* ----- expert reviews (RM-21.6) -----
     When a permanent assignment comes due, PACT opens a review for that person on the current
     published text (an ordinary review assignment marked with expert_id and on_version), due in
     14 days, with the usual reminders. Their answer records the review date for those parts. */
  const EXPERT_DAYS = 14;
  H.expertTick = async () => {
    const t = today();
    const rows = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('doc_people.role', 'expert').whereNull('docs.deleted_at')
      .whereNotNull('doc_people.user_id').whereNotNull('doc_people.next_due').andWhere('doc_people.next_due', '<=', t).select('doc_people.*');
    let opened = 0;
    for (const r of rows) {
      if (await db('assignments').where({ expert_id: r.id }).whereIn('status', ['open', 'submitted']).first()) continue;
      const doc = await getDoc(r.doc_id).catch(() => null);
      if (!doc || !doc.published_version) continue;
      const u = await db('users').where({ id: r.user_id, active: true }).first();
      if (!u) continue;
      // one open review per person on a document: if they already have one on the draft, wait for it
      if (await db('assignments').where({ doc_id: doc.id, reviewer_id: u.id, change_id: null }).whereIn('status', ['open', 'submitted']).first()) continue;
      const { content } = await H.subReviewed(doc);
      const have = new Set(content.secs.flatMap(x => x.subs.map(v => v.id)));
      const subs = J(r.subs, []).filter(id => have.has(id));
      if (!subs.length) continue;
      const due = H.addDays(t, EXPERT_DAYS);
      const [aid] = (await db('assignments').insert({ doc_id: doc.id, dept_id: doc.dept_id, reviewer_id: u.id, assigned_by: r.added_by, subs: JSON.stringify(subs), due_on: due,
        note: r.note || null, status: 'open', created_at: now(), change_id: null, include_sugg: false, expert_id: r.id, on_version: doc.published_version }).returning('id')).map(x => x.id ?? x);
      await db('audit').insert({ at: now(), user_id: null, dept_id: doc.dept_id, action: 'expert.review.open', target: `doc:${doc.id}`, detail: JSON.stringify({ who: u.username, review: aid, subsections: subs.length, due_on: due }) });
      const L = require('./changes').labels(content), labs = subs.map(id => (L.get(id) || {}).label).filter(Boolean);
      await N.notify(u.id, { cat: 'reviews', kind: 'review.expert', doc_id: doc.id, link: docLink(doc.id, 'expert'),
        title: `Your regular review of ${labs.length > 4 ? labs.length + ' subsections' : labs.join(', ')} in “${doc.title}” is open: report back by ${due}`,
        body: 'Read your parts of the published text. Send a review report, or answer “Reviewed: no changes needed”.' });
      opened++;
    }
    return opened;
  };
  // An expert answered: record the review date for their parts, schedule the next one, and tell
  // the approvers once every part of the document has been reviewed within the cycle.
  H.expertDone = async (req, a, noChanges) => {
    const doc = await getDoc(a.doc_id), subs = JSON.parse(a.subs), t = today();
    await db('sub_reviews').where({ assignment_id: a.id }).del(); // an amended report counts once
    await db('sub_reviews').insert(subs.map(sub => ({ doc_id: doc.id, sub, reviewed_on: t, user_id: req.user.id, assignment_id: a.id, no_changes: !!noChanges, created_at: now() })));
    const row = await db('doc_people').where({ id: a.expert_id }).first();
    if (row) await db('doc_people').where({ id: row.id }).update({ next_due: H.addMonths(t, cycleOf(row, doc)) });
    await audit(req, doc.dept_id, noChanges ? 'expert.review.no_changes' : 'expert.review.report', `doc:${doc.id}`, { review: a.id, subsections: subs.length });
    await H.checkCycle(doc);
  };
  H.checkCycle = async doc => {
    const { start, content, sr } = await H.subReviewed(doc);
    if (!start || !content) return false;
    const recent = sr.filter(r => r.reviewed_on >= start);
    if (!recent.length) return false;
    const all = content.secs.flatMap(x => x.subs);
    if (!all.every(u => recent.some(r => r.sub === u.id) || (u.date && u.date > start))) return false;
    const dates = await H.docDates(doc, doc.published_version);
    await N.once(`cycle-ready:${doc.id}:${dates.edition}`, async () => N.notify(await N.docMembers(doc, 'approver'), { cat: 'drafts', kind: 'doc.review_ready', doc_id: doc.id, link: docLink(doc.id),
      title: `Every subsection of “${doc.title}” has been reviewed since ${start}: it’s ready to be marked as fully reviewed`, body: 'Open History and choose “Mark as fully reviewed”, or publish the draft with “This was a full review” ticked if the reviews led to changes.' }));
    return true;
  };

  /* ----- expert coverage (RM-21.7) ----- */
  // Per subsection: who looks after it, and when it was last reviewed. For editors and approvers.
  H.coverage = async doc => {
    const rows = (await db('doc_people').where({ doc_id: doc.id, role: 'expert' })).filter(r => r.user_id);
    const nm = await names(rows.map(r => r.user_id));
    const { map } = await H.subReviewed(doc);
    const out = {};
    map.forEach((d, id) => { out[id] = { experts: [], reviewed: d }; });
    rows.forEach(r => J(r.subs, []).forEach(id => { (out[id] = out[id] || { experts: [], reviewed: null }).experts.push(nm[r.user_id] || ''); }));
    return out;
  };
  // One list per department: every permanent assignment, and the parts nobody covers.
  app.get('/api/depts/:did/coverage', wrap(async (req, res) => {
    const u = need(req), deptId = Number(req.params.did);
    const dp = await db('departments').where({ id: deptId }).first();
    if (!dp) fail(404, 'Department not found.');
    if (rankIn(await makeCtx(u), deptId) < RANK.editor) fail(403, 'Editors, approvers and admins of the department can see this.');
    const docs = await db('docs').where({ dept_id: deptId }).whereNull('deleted_at').orderBy('title');
    const t = today(), list = [], gaps = [];
    for (const d0 of docs) {
      const doc = await getDoc(d0.id);
      if (!doc.published_version) continue;
      const { map, content } = await H.subReviewed(doc);
      const L = require('./changes').labels(content);
      const rows = await db('doc_people').where({ doc_id: doc.id, role: 'expert' });
      const nm = await names(rows.map(r => r.user_id));
      const covered = new Set();
      for (const r of rows) {
        const subs = J(r.subs, []).filter(id => map.has(id));
        subs.forEach(id => covered.add(id));
        const open = await db('assignments').where({ expert_id: r.id }).whereIn('status', ['open', 'submitted']).first();
        list.push({ doc_id: doc.id, title: doc.title, id: r.id, expert: nm[r.user_id] || '', labels: subs.map(id => (L.get(id) || {}).label), last_reviewed: subs.map(id => map.get(id)).filter(Boolean).sort()[0] || null,
          next_due: r.next_due, overdue: !!(open && open.status === 'open' && open.due_on && open.due_on < t), due: !!(r.next_due && r.next_due <= t), review: open ? { status: open.status, due_on: open.due_on } : null, flag: FLAG_TEXT(r.flag), cycle: cycleOf(r, doc) });
      }
      const missing = [...map.keys()].filter(id => !covered.has(id));
      if (missing.length) gaps.push({ doc_id: doc.id, title: doc.title, total: map.size, parts: missing.map(id => ({ label: (L.get(id) || {}).label, title: (L.get(id) || {}).text })) });
    }
    res.json({ dept: { id: dp.id, code: dp.code, name: dp.name }, experts: list, uncovered: gaps });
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

  /* ----- delegation (RM-21.9) -----
     An approver who will be out names someone to approve for them between two dates: for all their
     documents, one department, or chosen documents. Set up by the approver, or by an admin when the
     approver is out unexpectedly. The approver can still act themselves; the delegate can't pass it on. */
  const SCOPES = { all: 'all their documents', dept: 'one department', docs: 'chosen documents' };
  async function dlgOut(d) {
    const nm = await names([d.approver_id, d.delegate_id, d.created_by, d.ended_by]);
    const dp = d.dept_id ? await db('departments').where({ id: d.dept_id }).first() : null;
    const ids = J(d.doc_ids, []);
    const docs = ids.length ? await db('docs').whereIn('id', ids).select('id', 'title') : [];
    const t = today();
    return { id: d.id, approver_id: d.approver_id, approver: nm[d.approver_id] || '', delegate_id: d.delegate_id, delegate: nm[d.delegate_id] || '', scope: d.scope, dept_id: d.dept_id, dept_code: dp ? dp.code : null,
      docs: docs.map(x => ({ id: x.id, title: x.title })), starts_on: d.starts_on, ends_on: d.ends_on, note: d.note, created_by: nm[d.created_by] || '', created_at: d.created_at,
      ended_at: d.ended_at, ended_by: nm[d.ended_by] || null, flag: FLAG_TEXT(d.flag),
      status: d.ended_at ? 'ended' : d.ends_on < t ? 'ended' : d.starts_on > t ? 'upcoming' : 'running' };
  }
  const scopeText = o => (o.scope === 'all' ? 'all your documents' : o.scope === 'dept' ? `${o.dept_code} documents` : o.docs.map(x => `“${x.title}”`).join(', '));
  // Departments a delegation reaches, for admins and notices.
  async function dlgDepts(d, pctx) {
    if (d.scope === 'dept') return [d.dept_id];
    if (d.scope === 'docs') return [...new Set((await db('docs').whereIn('id', J(d.doc_ids, [])).select('dept_id')).map(x => x.dept_id))];
    const ds = (await db('departments').select('id')).map(x => x.id).filter(id => rankIn(pctx, id) >= RANK.approver);
    const viaDocs = Object.entries(pctx.docRoles).filter(([, r]) => r >= RANK.approver).map(([id]) => Number(id));
    if (viaDocs.length) (await db('docs').whereIn('id', viaDocs).select('dept_id')).forEach(x => ds.push(x.dept_id));
    return [...new Set(ds)];
  }
  async function adminsOf(deptIds) {
    if (!deptIds.length) return [];
    return (await db('memberships').join('users', 'users.id', 'memberships.user_id').whereIn('memberships.dept_id', deptIds).where({ 'memberships.role': 'admin', 'users.active': true }).select('users.id')).map(r => r.id);
  }
  async function dlgTell(d, actor, title, body) {
    const p = await db('users').where({ id: d.approver_id }).first();
    const admins = await adminsOf(await dlgDepts(d, await makeCtx(p, { noDelegation: true })));
    await N.notify([d.approver_id, d.delegate_id, ...admins], { cat: 'access', kind: 'delegation', actor, link: '#account-delegation', title, body: body || null });
  }
  // May this person set up or change a delegation for that approver? Themselves, a site admin, or an
  // admin of every department it reaches.
  async function mayDelegate(req, approverId, depts) {
    if (req.user.id === approverId || req.user.is_admin) return;
    const mine = (await db('memberships').where({ user_id: req.user.id, role: 'admin' }).select('dept_id')).map(r => r.dept_id);
    if (!depts.length || !depts.every(id => mine.includes(id))) fail(403, 'Only the approver, or an admin of every department it covers, can set this up.');
  }
  async function checkDelegation(req, b, old) {
    const approverId = old ? old.approver_id : Number(b.approver_id) || req.user.id;
    const p = await db('users').where({ id: approverId, active: true }).first();
    if (!p) fail(400, 'Choose the approver who will be out.');
    const pctx = await makeCtx(p, { noDelegation: true });
    const scope = old ? old.scope : b.scope;
    if (!SCOPES[scope]) fail(400, 'Choose all documents, one department, or chosen documents.');
    const o = { approver_id: approverId, scope };
    if (scope === 'dept') {
      o.dept_id = old ? old.dept_id : Number(b.dept_id);
      if (!(await db('departments').where({ id: o.dept_id }).first())) fail(400, 'Choose the department.');
      if (rankIn(pctx, o.dept_id) < RANK.approver) fail(400, `${p.name} isn’t an approver in that department.`);
    }
    if (scope === 'docs') {
      const ids = old ? J(old.doc_ids, []) : [...new Set((Array.isArray(b.doc_ids) ? b.doc_ids : []).map(Number))];
      if (!ids.length) fail(400, 'Choose at least one document.');
      for (const id of ids) { const doc = await getDoc(id).catch(() => null); if (!doc || !docAccess(pctx, doc).approve) fail(400, `${p.name} isn’t an approver of one of those documents.`); }
      o.doc_ids = JSON.stringify(ids);
    }
    const depts = await dlgDepts({ ...o }, pctx);
    if (!depts.length) fail(400, `${p.name} isn’t an approver anywhere, so there’s nothing to delegate.`);
    await mayDelegate(req, approverId, depts);
    const delegateId = b.delegate_id !== undefined ? Number(b.delegate_id) : old.delegate_id;
    const dl = await db('users').where({ id: delegateId, active: true }).first();
    if (!dl) fail(400, 'Choose who approves while they’re out.');
    if (dl.id === approverId) fail(400, 'Choose someone else to approve for them.');
    const dctx = await makeCtx(dl, { noDelegation: true });
    // the delegate must be a member (at least) of the department(s): for "all", of at least one
    const okDepts = depts.filter(id => rankIn(dctx, id) >= 1);
    if (scope === 'all' ? !okDepts.length : okDepts.length < depts.length) fail(400, `${dl.name} must be a member of ${scope === 'all' ? 'at least one of their departments' : 'the department'} to approve there.`);
    o.delegate_id = dl.id;
    o.starts_on = b.starts_on !== undefined ? b.starts_on : old.starts_on;
    o.ends_on = b.ends_on !== undefined ? b.ends_on : old.ends_on;
    if (!isDate(o.starts_on) || !isDate(o.ends_on)) fail(400, 'Give the first and last day.');
    if (!old && o.starts_on < today()) fail(400, 'It can’t start in the past.');
    if (o.ends_on < o.starts_on) fail(400, 'The last day is before the first.');
    if (o.ends_on < today()) fail(400, 'The last day has already passed. End it instead.');
    if (b.note !== undefined) o.note = str(b.note, 1000) || null;
    return { o, p, dl, depts, partial: scope === 'all' && okDepts.length < depts.length };
  }
  app.get('/api/delegations', wrap(async (req, res) => {
    const u = need(req);
    let rows = await db('delegations').where(q => q.where({ approver_id: u.id }).orWhere({ delegate_id: u.id })).orderBy('starts_on', 'desc').limit(100);
    // admins also see delegations in their departments
    const adminOf = u.is_admin ? null : (await db('memberships').where({ user_id: u.id, role: 'admin' }).select('dept_id')).map(r => r.dept_id);
    if (u.is_admin || adminOf.length) {
      const more = await db('delegations').whereNull('ended_at').andWhere('ends_on', '>=', today());
      for (const d of more) {
        if (rows.some(r => r.id === d.id)) continue;
        const p = await db('users').where({ id: d.approver_id }).first();
        if (u.is_admin || (await dlgDepts(d, await makeCtx(p, { noDelegation: true }))).some(id => adminOf.includes(id))) rows.push(d);
      }
    }
    res.json(await Promise.all(rows.map(dlgOut)));
  }));
  app.post('/api/delegations', wrap(async (req, res) => {
    need(req);
    const { o, p, dl, partial } = await checkDelegation(req, req.body || {}, null);
    const [id] = (await db('delegations').insert({ ...o, created_by: req.user.id, created_at: now() }).returning('id')).map(r => r.id ?? r);
    const d = await db('delegations').where({ id }).first(), out = await dlgOut(d);
    await audit(req, o.dept_id || null, 'delegation.set', `user:${p.username}`, { delegate: dl.username, scope: o.scope, dept: out.dept_code || undefined, docs: out.docs.length ? out.docs.map(x => x.id) : undefined, starts_on: o.starts_on, ends_on: o.ends_on, by_admin: req.user.id !== p.id || undefined });
    await dlgTell(d, req.user.id, `${dl.name} will approve for ${p.name} from ${o.starts_on} to ${o.ends_on}${req.user.id !== p.id ? ` (set up by ${req.user.name})` : ''}`, `Covers ${scopeText(out).replace('your', 'their')}.${o.note ? ' ' + o.note : ''}`);
    if (o.starts_on <= today()) await H.delegationTick();
    res.json({ id, partial });
  }));
  app.put('/api/delegations/:did', wrap(async (req, res) => {
    need(req);
    const d = await db('delegations').where({ id: Number(req.params.did) }).first();
    if (!d) fail(404, 'Not found.');
    const p = await db('users').where({ id: d.approver_id }).first();
    if (d.ended_at || d.ends_on < today()) fail(409, 'This delegation has already ended.');
    if (req.body.end) {
      await mayDelegate(req, d.approver_id, await dlgDepts(d, await makeCtx(p, { noDelegation: true })));
      await db('delegations').where({ id: d.id }).update({ ended_at: now(), ended_by: req.user.id });
      await audit(req, d.dept_id || null, 'delegation.end', `user:${p.username}`, { delegation: d.id, early: true });
      await H.delegationTick();
      return res.json({ ok: true });
    }
    const { o, dl } = await checkDelegation(req, req.body || {}, d);
    await db('delegations').where({ id: d.id }).update({ delegate_id: o.delegate_id, starts_on: o.starts_on, ends_on: o.ends_on, note: o.note !== undefined ? o.note : d.note, flag: null, flagged_at: null });
    await audit(req, d.dept_id || null, 'delegation.change', `user:${p.username}`, { delegation: d.id, delegate: dl.username, starts_on: o.starts_on, ends_on: o.ends_on });
    const nd = await db('delegations').where({ id: d.id }).first();
    await dlgTell(nd, req.user.id, `${req.user.name} changed the delegation: ${dl.name} approves for ${p.name} from ${o.starts_on} to ${o.ends_on}`);
    if (dl.id !== d.delegate_id) await N.notify(d.delegate_id, { cat: 'access', kind: 'delegation', actor: req.user.id, link: '#account-delegation', title: `You no longer approve for ${p.name}` });
    res.json({ ok: true });
  }));
  // Start and end notices, and the summary for the approver when they're back. Runs with the
  // scheduler, and right away when a delegation starts today or is ended early.
  // Shares ending within 7 days: the reader hears once, so they can ask for more time.
  H.shareTick = async () => {
    const t = today();
    const rows = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('doc_people.role', 'reader').whereNull('docs.deleted_at').whereNotNull('doc_people.ends_on')
      .andWhere('doc_people.ends_on', '>=', t).andWhere('doc_people.ends_on', '<=', H.addDays(t, 7)).select('doc_people.*', 'docs.title');
    for (const r of rows) await N.once(`share-exp:${r.id}:${r.ends_on}`, () => tell(r, null, { id: r.doc_id }, `Your read-only access to “${r.title}” ends ${r.ends_on}`, 'Ask the document’s approver if you still need it.'));
  };
  H.delegationTick = async () => {
    const t = today();
    const rows = await db('delegations').where(q => q.where('starts_on', '<=', t).orWhereNotNull('ended_at')).andWhere('created_at', '>=', H.addDays(t, -400));
    for (const d of rows) {
      const nm = await names([d.approver_id, d.delegate_id]);
      const cancelled = d.ended_at && d.ended_at.slice(0, 10) < d.starts_on; // ended before it began
      if (cancelled) { await N.once(`dlg-end:${d.id}`, () => dlgTell(d, null, `The delegation for ${nm[d.approver_id]} to ${nm[d.delegate_id]} (${d.starts_on} to ${d.ends_on}) was cancelled before it started`)); continue; }
      if (d.starts_on <= t) await N.once(`dlg-start:${d.id}`, () => dlgTell(d, null, `${nm[d.delegate_id]} is now approving for ${nm[d.approver_id]}, until ${d.ends_on}`));
      if (d.ended_at || d.ends_on < t) await N.once(`dlg-end:${d.id}`, async () => {
        await dlgTell(d, null, `${nm[d.delegate_id]} is no longer approving for ${nm[d.approver_id]}${d.ended_at ? ' (ended early)' : ''}`);
        // what was approved on their behalf
        const until = d.ended_at || H.addDays(d.ends_on, 1) + 'T23:59:59';
        const acts = (await db('audit').where('at', '>=', d.starts_on).andWhere('at', '<=', until).andWhere({ user_id: d.delegate_id }).andWhere('detail', 'like', `%"for_id":${d.approver_id},%`).orderBy('id'))
          .filter(a => ['doc.publish', 'review.approve', 'chain.approve', 'doc.full_review'].includes(a.action));
        const docs = acts.length ? Object.fromEntries((await db('docs').whereIn('id', [...new Set(acts.map(a => Number(String(a.target).slice(4))))]).select('id', 'title')).map(x => [x.id, x.title])) : {};
        const lab = { 'doc.publish': 'published', 'review.approve': 'signed off a subsection of', 'chain.approve': 'approved', 'doc.full_review': 'marked as fully reviewed' };
        const lines = acts.map(a => `${String(a.at).slice(0, 10)}: ${lab[a.action]} “${docs[Number(String(a.target).slice(4))] || 'a document'}”`);
        await N.notify(d.approver_id, { cat: 'access', kind: 'delegation.summary', link: '#account-delegation',
          title: acts.length ? `While you were out, ${nm[d.delegate_id]} acted for you ${acts.length} time${acts.length > 1 ? 's' : ''}` : `While you were out, ${nm[d.delegate_id]} didn’t need to approve anything for you`,
          body: lines.length ? lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n…and ${lines.length - 60} more (see the activity log)` : '') : null });
      });
    }
  };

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
