'use strict';
// RM-21 people and access: the People panel of a document (document roles, shares, subject-matter
// experts), delegations, expert reviews and coverage, and the admin views. Permission decisions are
// made in access.js; this file only checks what docAccess() says.
const { db } = require('./db');
const cfg = require('./cfg');
const NM = require('./names');
const { makeCtx, docAccess, today, live, running, covers, J, can, isMember, deptPerms, deptsWith, roleMap } = require('./access');
const { PERMS } = require('./perms');
const N = require('./notify');

const ROLE_LABEL = { role: 'role', reader: 'read-only access', expert: 'subject-matter expert' };
// How one assignment reads in a notice: a document role by its role's name (RM-23.7).
const labelOf = (row, R) => (row.role === 'role' ? ((R && R.get(row.role_id)) || { name: 'role' }).name.toLowerCase() : ROLE_LABEL[row.role]);
const FLAG_TEXT = f => (!f ? null : f === 'inactive' ? 'Their account was turned off' : f.startsWith('left:') ? `They’re no longer in ${f.slice(5)}` : f);

module.exports = function mount(app, H) {
  const { wrap, need, fail, str, isDate, now, audit, ctxDoc, getDoc, names, docLink } = H;

  // The people of one document, with names. Groups show their name and size.
  async function peopleOf(doc) {
    const rows = await db('doc_people').where({ doc_id: doc.id }).orderBy('id');
    const nm = await names(rows.flatMap(r => [r.user_id, r.added_by]));
    const users = rows.some(r => r.user_id) ? await db('users').whereIn('id', rows.filter(r => r.user_id).map(r => r.user_id)).select('id', 'username', 'active') : [];
    const mem = await db('memberships').where({ dept_id: doc.dept_id }).select('user_id', 'role');
    const R = await roleMap();
    const gs = rows.some(r => r.group_id) ? await db('pact_groups').whereIn('id', rows.filter(r => r.group_id).map(r => r.group_id)) : [];
    const gsize = {};
    if (gs.length) (await db('group_members').whereIn('group_id', gs.map(g => g.id))).forEach(m => { gsize[m.group_id] = (gsize[m.group_id] || 0) + 1; });
    const t = today();
    const rv = rows.some(r => r.role === 'expert') ? await H.subReviewed(doc) : null;
    const L = rv && rv.content ? require('./changes').labels(rv.content) : null;
    return rows.map(r => {
      const u = users.find(x => x.id === r.user_id), g = gs.find(x => x.id === r.group_id), m = mem.find(x => x.user_id === r.user_id);
      return { id: r.id, role: r.role, role_id: r.role_id || null, role_name: r.role === 'role' && R.get(r.role_id) ? R.get(r.role_id).name : null, user_id: r.user_id, group_id: r.group_id, name: g ? g.name : nm[r.user_id] || '', username: u ? u.username : null, group_size: g ? gsize[g.id] || 0 : undefined,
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
    if (!x.acc.people) fail(403, 'Only this document’s approvers and people with People and access can manage its people.');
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
  async function cleanRow(doc, b, old, req, acc) {
    let role = old ? old.role : b.role;
    // the old "editor" and "approver" are now the built-in roles of those names
    if (!old && (role === 'editor' || role === 'approver')) { b = { ...b, role_id: b.role_id || role }; role = 'role'; }
    if (!ROLE_LABEL[role]) fail(400, 'Choose a role, read-only access or subject-matter expert.');
    const o = {};
    if (role === 'role' && (!old || b.role_id !== undefined)) {
      // RM-23.5: nobody gives a role with a permission they don't hold
      const r = await H.roleFor(String(b.role_id || ''), doc.dept_id);
      H.within(req, acc.perms, r, 'give');
      if (old && old.role_id !== r.id) { const was = (await roleMap()).get(old.role_id); if (was) H.within(req, acc.perms, was, 'take away'); }
      o.role_id = r.id;
    }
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
      o.subs = role === 'role' ? null : subs && subs.length ? JSON.stringify(subs) : null;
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
    return { o, role };
  }

  // RM-36.1: the document's approvers can also take suggestions from the people it's shared with.
  app.put('/api/docs/:id/suggest-shared', wrap(async (req, res) => {
    const { doc, acc } = await H.ctxDoc(req, req.params.id);
    if (!acc.approve) H.fail(403, 'Only this document’s approvers can change who may suggest changes.');
    const on = !!req.body.on;
    await db('docs').where({ id: doc.id }).update({ suggest_shared: on });
    await H.audit(req, doc.dept_id, 'doc.suggest_shared', `doc:${doc.id}`, { on });
    res.json({ ok: true });
  }));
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
    return { suggest_shared: !!doc.suggest_shared, people: await peopleOf(doc), chain: chain ? { mode: chain.mode, steps: chain.steps.map(id => ({ user_id: id, name: cn[id] || '' })) } : null, delegations: out, dept_id: doc.dept_id };
  };

  app.post('/api/docs/:id/people', wrap(async (req, res) => {
    const { doc, acc } = await managed(req, req.params.id);
    const { o, role } = await cleanRow(doc, { subs: null, ...req.body }, null, req, acc);
    const R = await roleMap();
    const dup = await db('doc_people').where({ doc_id: doc.id, role }).modify(q => { if (role === 'role') q.where({ role_id: o.role_id }); }).where(q => (o.user_id ? q.where({ user_id: o.user_id }) : q.where({ group_id: o.group_id }))).first();
    if (dup) fail(409, `They already have ${role === 'role' ? 'the role “' + R.get(o.role_id).name + '”' : ROLE_LABEL[role]} on this document. Change that one instead.`);
    if (role === 'expert' && !o.next_due) o.next_due = await H.firstDue(doc, J(o.subs, []), o.cycle_months);
    const [id] = (await db('doc_people').insert({ doc_id: doc.id, role, ...o, added_by: req.user.id, added_at: now() }).returning('id')).map(r => r.id ?? r);
    const row = await db('doc_people').where({ id }).first();
    await audit(req, doc.dept_id, 'people.add', `doc:${doc.id}`, { who: await whoLabel(row), role: role === 'role' ? R.get(row.role_id).name : role, parts: J(row.subs, null) ? J(row.subs, []).length : 'all', ends_on: row.ends_on || undefined, restricted: row.restricted || undefined });
    const what = role === 'reader' ? `read-only access to ${partsText(J(row.subs, null))} of “${doc.title}”${row.ends_on ? ` until ${row.ends_on}` : ''}`
      : role === 'expert' ? `the subject-matter expert for ${partsText(J(row.subs, null))} of “${doc.title}”` : `${H.roleWords(R.get(row.role_id))} of “${doc.title}”`;
    await tell(row, req.user.id, doc, `${req.user.name} made you ${role === 'reader' ? 'a reader with ' + what : what}`, row.note);
    res.json({ id });
  }));

  app.put('/api/doc-people/:pid', wrap(async (req, res) => {
    const row = await db('doc_people').where({ id: Number(req.params.pid) }).first();
    if (!row) fail(404, 'Not found.');
    const { doc, acc } = await managed(req, row.doc_id);
    const R = await roleMap();
    if (row.role === 'role' && R.get(row.role_id)) H.within(req, acc.perms, R.get(row.role_id), 'change');
    const { o } = await cleanRow(doc, req.body, row, req, acc);
    const lab = labelOf(row, R);
    const handed = (o.user_id !== undefined && o.user_id !== row.user_id) || (o.group_id !== undefined && o.group_id !== row.group_id);
    if (handed) {
      const dup = await db('doc_people').where({ doc_id: doc.id, role: row.role }).whereNot({ id: row.id }).modify(q => { if (row.role === 'role') q.where({ role_id: o.role_id || row.role_id }); }).where(q => (o.user_id ? q.where({ user_id: o.user_id }) : q.where({ group_id: o.group_id }))).first();
      if (dup) fail(409, `They already have ${row.role === 'role' ? 'that role' : lab} on this document.`);
      o.flag = null; o.flagged_at = null;
    }
    if (row.role === 'expert' && (o.subs !== undefined || o.cycle_months !== undefined) && req.body.next_due === undefined)
      o.next_due = await H.firstDue(doc, J(o.subs !== undefined ? o.subs : row.subs, []), o.cycle_months !== undefined ? o.cycle_months : row.cycle_months);
    if (!Object.keys(o).length) return res.json({ ok: true });
    await db('doc_people').where({ id: row.id }).update(o);
    const next = await db('doc_people').where({ id: row.id }).first();
    await audit(req, doc.dept_id, handed ? 'people.handover' : 'people.change', `doc:${doc.id}`, { from: handed ? await whoLabel(row) : undefined, who: await whoLabel(next), role: row.role === 'role' ? labelOf(next, R) : row.role, ...o, role_id: undefined, subs: o.subs !== undefined ? J(o.subs, 'all') : undefined });
    if (handed) {
      await tell(row, req.user.id, doc, `${req.user.name} handed your ${lab} on “${doc.title}” to someone else`);
      await tell(next, req.user.id, doc, `${req.user.name} made you ${row.role === 'expert' ? `the subject-matter expert for ${partsText(J(next.subs, null))} of “${doc.title}”, taking over` : row.role === 'reader' ? `a reader of “${doc.title}”, taking over` : `${H.roleWords(R.get(next.role_id))} of “${doc.title}”, taking over`}`, next.note);
    } else await tell(next, req.user.id, doc, `${req.user.name} changed your ${lab} on “${doc.title}”${next.role === 'role' && next.role_id !== row.role_id ? `: you’re now ${H.roleWords(R.get(next.role_id))}` : ''}${next.ends_on && next.ends_on !== row.ends_on ? `: it now ends ${next.ends_on}` : ''}`);
    res.json({ ok: true });
  }));

  app.delete('/api/doc-people/:pid', wrap(async (req, res) => {
    const row = await db('doc_people').where({ id: Number(req.params.pid) }).first();
    if (!row) fail(404, 'Not found.');
    const { doc, acc } = await managed(req, row.doc_id);
    const R = await roleMap();
    if (row.role === 'role' && R.get(row.role_id)) H.within(req, acc.perms, R.get(row.role_id), 'take away');
    await db('doc_people').where({ id: row.id }).del();
    await audit(req, doc.dept_id, 'people.remove', `doc:${doc.id}`, { who: await whoLabel(row), role: row.role === 'role' ? labelOf(row, R) : row.role });
    await tell(row, req.user.id, doc, `${req.user.name} removed your ${labelOf(row, R)} on “${doc.title}”`);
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
  const EXPERT_DAYS = () => cfg.get('expert_days'); // RM-43: a setting (default 14)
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
      const due = H.addDays(t, EXPERT_DAYS());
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
    await N.once(`cycle-ready:${doc.id}:${dates.edition}`, async () => N.notify(await N.docMembers(doc, 'approve'), { cat: 'drafts', kind: 'doc.review_ready', doc_id: doc.id, link: docLink(doc.id),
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
    const P = deptPerms(await makeCtx(u), deptId);
    if (!['edit', 'approve', 'reviews', 'people'].some(x => P.has(x))) fail(403, 'Editors, approvers and admins of the department can see this.');
    res.json(await H.deptCoverage(dp));
  }));
  H.deptCoverage = async dp => {
    const deptId = dp.id;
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
      if (missing.length) gaps.push({ doc_id: doc.id, title: doc.title, total: map.size, has_experts: rows.length > 0, parts: missing.map(id => ({ label: (L.get(id) || {}).label, title: (L.get(id) || {}).text })) });
    }
    return { dept: { id: dp.id, code: dp.code, name: dp.name }, experts: list, uncovered: gaps };
  };

  /* ----- RM-24.1 Needs attention: what's waiting in the departments this person looks after ----- */
  app.get('/api/admin/attention', wrap(async (req, res) => { res.json({ items: await H.attentionFor(need(req)) }); }));
  H.attentionFor = async u => {
    const ctx = await makeCtx(u, { noDelegation: true });
    const depts = await db('departments').orderBy('code');
    const has = (d, p) => deptPerms(ctx, d.id).has(p);
    const items = [];
    const add = (kind, dept, count, text, link) => { if (count) items.push({ kind, dept: dept ? dept.code : null, count, text, link }); };
    // access requests waiting, where they decide them
    for (const d of depts) {
      if (!(has(d, 'people') || has(d, N.GRANT_PERM[d.grant_role || 'approver']))) continue;
      const n = Number((await db('access_requests').where({ dept_id: d.id, status: 'pending' }).count({ n: '*' }))[0].n);
      add('requests', d, n, `${n} read-access request${n > 1 ? 's' : ''} waiting`, '#admin/people/requests');
    }
    for (const d of depts.filter(x => has(x, 'people'))) {
      // experts: overdue reviews, and parts nobody looks after
      const c = await H.deptCoverage(d);
      // parts with no expert count only on documents that use experts at all
      const late = c.experts.filter(x => x.overdue).length, gaps = c.uncovered.filter(g => g.has_experts).reduce((t, g) => t + g.parts.length, 0);
      add('experts', d, late, `${late} subject-matter expert review${late > 1 ? 's are' : ' is'} overdue`, '#admin/documents/experts');
      add('uncovered', d, gaps, `${gaps} subsection${gaps > 1 ? 's have' : ' has'} no subject-matter expert`, '#admin/documents/experts');
      // places of people who were turned off or left
      const fl = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('docs.dept_id', d.id).whereNull('docs.deleted_at').whereNotNull('doc_people.flag').select('docs.id', 'docs.title');
      for (const [id, title] of [...new Map(fl.map(x => [x.id, x.title]))]) add('flags', d, fl.filter(x => x.id === id).length, `“${title}”: places to hand to someone else (people who were turned off or left)`, `#doc-${id}-people`);
    }
    const fd = (await db('delegations').whereNull('ended_at').whereNotNull('flag').andWhere('ends_on', '>=', today()));
    const mine = await deptsWith(ctx, 'people');
    let nfd = 0;
    for (const d of fd) { const p = await db('users').where({ id: d.approver_id }).first(); const ds = p ? await dlgDepts(d, await makeCtx(p, { noDelegation: true })) : []; if (u.is_admin || ds.some(id => mine.includes(id))) nfd++; }
    add('delegations', null, nfd, `${nfd} delegation${nfd > 1 ? 's need' : ' needs'} changing or ending (the approver or delegate was turned off or left)`, '#admin/people/delegations');
    if (u.is_admin) {
      const st = await H.B.getState();
      if (H.B.sqliteFile() && process.env.BACKUP_OFF !== '1') {
        if (st.last_at && !st.last_ok) add('backup', null, 1, `The last backup failed: ${st.last_error || 'see Backups'}`, '#admin/site/backups');
        else if (st.last_ok_at && Date.now() - new Date(st.last_ok_at).getTime() > 2 * 864e5) add('backup', null, 1, `No backup has worked since ${st.last_ok_at.slice(0, 10)}`, '#admin/site/backups');
      }
      const failed = await db('notifications').where({ mailed: 'failed' }).andWhere('created_at', '>=', new Date(Date.now() - 7 * 864e5).toISOString()).count({ n: '*' });
      const nf = Number(failed[0].n);
      add('mail', null, nf, `${nf} email${nf > 1 ? 's' : ''} couldn’t be sent in the last week`, '#admin/site/mail');
    }
    return items;
  };

  /* ----- RM-24.4 My access: the "Who has access" view of yourself, read-only ----- */
  app.get('/api/me/access', wrap(async (req, res) => {
    const u = need(req);
    const a = await accessOfPerson(await db('users').where({ id: u.id }).first(), u.__scope ? [...u.__scope] : null);
    a.viewed_as = H.viewedAs ? await H.viewedAs(u.id) : [];
    const pending = await db('access_requests').join('departments', 'departments.id', 'access_requests.dept_id').where({ user_id: u.id, status: 'pending' }).select('departments.code', 'access_requests.created_at');
    res.json({ ...a, pending });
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
    const ds = (await db('departments').select('id')).map(x => x.id).filter(id => can(pctx, id, 'approve'));
    const viaDocs = Object.entries(pctx.docPerms).filter(([, r]) => r.has('approve')).map(([id]) => Number(id));
    if (viaDocs.length) (await db('docs').whereIn('id', viaDocs).select('dept_id')).forEach(x => ds.push(x.dept_id));
    return [...new Set(ds)];
  }
  async function adminsOf(deptIds) {
    if (!deptIds.length) return [];
    return [...new Set((await Promise.all(deptIds.map(id => N.deptMembers(id, 'people')))).flat())];
  }
  async function dlgTell(d, actor, title, body) {
    const p = await db('users').where({ id: d.approver_id }).first();
    const admins = await adminsOf(await dlgDepts(d, await makeCtx(p, { noDelegation: true })));
    await N.notify([d.approver_id, d.delegate_id, ...admins], { cat: 'access', kind: 'delegation', actor, link: '#account/away', title, body: body || null });
  }
  // May this person set up or change a delegation for that approver? Themselves, a site admin, or an
  // admin of every department it reaches.
  async function mayDelegate(req, approverId, depts) {
    if (req.user.id === approverId || req.user.is_admin) return;
    const mine = await deptsWith(await makeCtx(req.user, { noDelegation: true }), 'people');
    if (!depts.length || !depts.every(id => mine.includes(id))) fail(403, 'Only the approver, or someone with People and access in every department it covers, can set this up.');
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
      if (!can(pctx, o.dept_id, 'approve')) fail(400, `${p.name} isn’t an approver in that department.`);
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
    const okDepts = depts.filter(id => isMember(dctx, id));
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
    const adminOf = u.is_admin ? null : await deptsWith(await makeCtx(u, { noDelegation: true }), 'people');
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
    if (dl.id !== d.delegate_id) await N.notify(d.delegate_id, { cat: 'access', kind: 'delegation', actor: req.user.id, link: '#account/away', title: `You no longer approve for ${p.name}` });
    res.json({ ok: true });
  }));
  // Start and end notices, and the summary for the approver when they're back. Runs with the
  // scheduler, and right away when a delegation starts today or is ended early.
  // Shares ending within 7 days: the reader hears once, so they can ask for more time.
  H.shareTick = async () => {
    const t = today();
    const rows = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('doc_people.role', 'reader').whereNull('docs.deleted_at').whereNotNull('doc_people.ends_on')
      .andWhere('doc_people.ends_on', '>=', t).andWhere('doc_people.ends_on', '<=', H.addDays(t, cfg.get('reader_ending_days'))).select('doc_people.*', 'docs.title');
    for (const r of rows) await N.once(`share-exp:${r.id}:${r.ends_on}`, () => tell(r, null, { id: r.doc_id }, `Your read-only access to “${r.title}” ends ${r.ends_on}`, 'Ask the document’s approver if you still need it.'));
  };
  H.delegationTick = async () => {
    const t = today();
    const rows = await db('delegations').where(q => q.where('starts_on', '<=', t).orWhereNotNull('ended_at')).andWhere('created_at', '>=', H.addDays(t, -400));
    for (const d of rows) {
      const nm = await names([d.approver_id, d.delegate_id]);
      const cancelled = d.ended_at && H.localDay(d.ended_at) < d.starts_on; // ended before it began (in local time)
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
        await N.notify(d.approver_id, { cat: 'access', kind: 'delegation.summary', link: '#account/away',
          title: acts.length ? `While you were out, ${nm[d.delegate_id]} acted for you ${acts.length} time${acts.length > 1 ? 's' : ''}` : `While you were out, ${nm[d.delegate_id]} didn’t need to approve anything for you`,
          body: lines.length ? lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n…and ${lines.length - 60} more (see the activity log)` : '') : null });
      });
    }
  };

  /* ================= RM-21.8 managing many departments ================= */
  // Departments this person administers (all of them for a site admin).
  const adminIds = req => H.adminDepts(req);
  const mustAnyAdmin = async req => { const ids = await adminIds(req); if (!ids.length) fail(403, 'Admins only.'); return ids; };

  /* ----- PACT groups -----
     A group (such as "Shift supervisors") belongs to one department, or to the whole site if a site
     admin makes it. It can hold a department role (viewer, editor or approver) and document roles
     and shares, so many people get them in one step. ad_group records the AD group it stands for,
     ready for county single sign-on (RM-02) to keep the members in step. */
  async function groupOut(g) {
    const mem = await db('group_members').join('users', 'users.id', 'group_members.user_id').where({ group_id: g.id }).orderBy('users.last_name').orderBy('users.first_name').select('users.id', 'users.name', 'users.username', 'users.active');
    const R = await roleMap();
    const roles = (await db('group_roles').join('departments', 'departments.id', 'group_roles.dept_id').where({ group_id: g.id }).select('group_roles.dept_id', 'group_roles.role_id', 'departments.code'))
      .map(r => ({ ...r, role: R.get(r.role_id) ? R.get(r.role_id).name : '' }));
    const docs = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where({ group_id: g.id }).whereNull('docs.deleted_at').select('doc_people.role', 'docs.id', 'docs.title');
    const dp = g.dept_id ? await db('departments').where({ id: g.dept_id }).first() : null;
    return { id: g.id, name: g.name, dept_id: g.dept_id, dept_code: dp ? dp.code : null, ad_group: g.ad_group, members: mem.map(m => ({ ...m, active: !!m.active })), roles, docs };
  }
  async function groupFor(req, gid, write) {
    const g = await db('pact_groups').where({ id: Number(gid) }).first();
    if (!g) fail(404, 'Group not found.');
    if (write && !(req.user.is_admin || (g.dept_id && (await adminIds(req)).includes(g.dept_id)))) fail(403, g.dept_id ? 'Only that department’s admins can change this group.' : 'Only site admins can change a site-wide group.');
    return g;
  }
  app.get('/api/groups', wrap(async (req, res) => {
    need(req);
    // for a document's People panel: the groups its managers can use (its department's and site-wide)
    if (req.query.doc) {
      const { doc } = await managed(req, req.query.doc);
      const gs = await db('pact_groups').where(q => q.where({ dept_id: doc.dept_id }).orWhereNull('dept_id')).orderBy('name');
      const n = {}; if (gs.length) (await db('group_members').whereIn('group_id', gs.map(g => g.id))).forEach(m => { n[m.group_id] = (n[m.group_id] || 0) + 1; });
      return res.json(gs.map(g => ({ id: g.id, name: g.name, size: n[g.id] || 0, site: !g.dept_id })));
    }
    const ids = await mustAnyAdmin(req);
    const gs = await db('pact_groups').where(q => { if (!req.user.is_admin) q.whereIn('dept_id', ids).orWhereNull('dept_id'); }).orderBy('name');
    res.json(await Promise.all(gs.map(groupOut)));
  }));
  app.post('/api/groups', wrap(async (req, res) => {
    const ids = await mustAnyAdmin(req);
    const name = str(req.body.name, 120);
    if (!name) fail(400, 'Name the group.');
    const deptId = req.body.dept_id ? Number(req.body.dept_id) : null;
    if (!deptId && !req.user.is_admin) fail(403, 'Only site admins can make site-wide groups. Choose your department.');
    if (deptId && !ids.includes(deptId)) fail(403, 'You need to be an admin of that department.');
    if (await db('pact_groups').where({ name, dept_id: deptId }).first()) fail(409, 'There’s already a group with that name.');
    const [id] = (await db('pact_groups').insert({ name, dept_id: deptId, ad_group: str(req.body.ad_group, 200) || null, created_by: req.user.id, created_at: now() }).returning('id')).map(r => r.id ?? r);
    await audit(req, deptId, 'group.create', `group:${id}`, { name });
    res.json({ id });
  }));
  app.put('/api/groups/:gid', wrap(async (req, res) => {
    const g = await groupFor(req, req.params.gid, true);
    const up = {};
    if (req.body.name !== undefined) { up.name = str(req.body.name, 120); if (!up.name) fail(400, 'Name the group.'); }
    if (req.body.ad_group !== undefined) up.ad_group = str(req.body.ad_group, 200) || null;
    if (Object.keys(up).length) await db('pact_groups').where({ id: g.id }).update(up);
    const add = [...new Set((req.body.add || []).map(Number).filter(Boolean))], rm = [...new Set((req.body.remove || []).map(Number).filter(Boolean))];
    const added = [];
    for (const uid of add) {
      if (!(await db('users').where({ id: uid, active: true }).first()) || await db('group_members').where({ group_id: g.id, user_id: uid }).first()) continue;
      await db('group_members').insert({ group_id: g.id, user_id: uid }); added.push(uid);
    }
    if (rm.length) await db('group_members').where({ group_id: g.id }).whereIn('user_id', rm).del();
    if (added.length || rm.length || Object.keys(up).length) await audit(req, g.dept_id, 'group.change', `group:${g.id}`, { ...up, added: added.length || undefined, removed: rm.length || undefined });
    const name = up.name || g.name;
    if (added.length) await N.notify(added, { cat: 'access', kind: 'group.member', actor: req.user.id, link: '#home', title: `${req.user.name} added you to the PACT group “${name}”`, body: (await groupOut(g)).roles.map(r => `${r.code}: ${r.role}`).join(', ') || null });
    if (rm.length) await N.notify(rm, { cat: 'access', kind: 'group.member', actor: req.user.id, link: '#home', title: `${req.user.name} took you out of the PACT group “${name}”` });
    res.json(await groupOut(await db('pact_groups').where({ id: g.id }).first()));
  }));
  app.put('/api/groups/:gid/roles/:did', wrap(async (req, res) => {
    const g = await groupFor(req, req.params.gid, false), deptId = Number(req.params.did);
    await H.mustAdmin(req, deptId);
    if (g.dept_id && g.dept_id !== deptId && !req.user.is_admin) fail(403, 'A department’s group holds roles in its own department only.');
    // RM-23.7: any role used in the department, built-in or custom, within the giver's own permissions
    const R = await roleMap(), wanted = req.body.role_id || req.body.role || null;
    const r = wanted ? await H.roleFor(String(wanted), deptId) : null;
    const mine = deptPerms(await makeCtx(req.user, { noDelegation: true }), deptId);
    const had = await db('group_roles').where({ group_id: g.id, dept_id: deptId }).first();
    if (r) H.within(req, mine, r, 'give');
    if (had && R.get(had.role_id) && (!r || had.role_id !== r.id)) H.within(req, mine, R.get(had.role_id), 'take away');
    await db('group_roles').where({ group_id: g.id, dept_id: deptId }).del();
    if (r) await db('group_roles').insert({ group_id: g.id, dept_id: deptId, role: r.key || 'custom', role_id: r.id });
    const dp = await db('departments').where({ id: deptId }).first();
    await audit(req, deptId, 'group.role', `group:${g.id}`, { group: g.name, role: r ? r.name : 'none' });
    const mem = (await db('group_members').where({ group_id: g.id })).map(m => m.user_id);
    await N.notify(mem, { cat: 'access', kind: 'role.changed', actor: req.user.id, link: '#home', title: r ? `As a member of “${g.name}”, you’re now ${H.roleWords(r)} in ${dp.code}` : `“${g.name}” no longer has a role in ${dp.code}` });
    res.json({ ok: true });
  }));
  app.delete('/api/groups/:gid', wrap(async (req, res) => {
    const g = await groupFor(req, req.params.gid, true);
    const docs = await db('doc_people').where({ group_id: g.id }).count({ n: '*' });
    if (Number(docs[0].n) && !req.body.confirm) fail(409, `This group holds ${docs[0].n} role${Number(docs[0].n) > 1 ? 's' : ''} on documents. Remove those first, or confirm to remove them with the group.`);
    await db.transaction(async trx => { await trx('doc_people').where({ group_id: g.id }).del(); await trx('group_roles').where({ group_id: g.id }).del(); await trx('group_members').where({ group_id: g.id }).del(); await trx('pact_groups').where({ id: g.id }).del(); });
    await audit(req, g.dept_id, 'group.delete', `group:${g.id}`, { name: g.name });
    res.json({ ok: true });
  }));

  /* ----- who has access ----- */
  const ROLE_WORD = { viewer: 'Viewer', editor: 'Editor', approver: 'Approver', admin: 'Admin' };
  // Everything one person holds, limited to the departments the asking admin looks after.
  async function accessOfPerson(u, scope) {
    const inScope = id => !scope || scope.includes(id);
    const deps = Object.fromEntries((await db('departments').select('id', 'code')).map(d => [d.id, d.code]));
    const out = { user: { id: u.id, name: u.name, username: u.username, email: u.email || '', active: !!u.active, is_admin: !!u.is_admin }, depts: [], docs: [], grants: [], delegations: [], groups: [], chains: [] };
    const R = await roleMap();
    const rn = id => (R.get(id) || { name: '' }).name, rp = id => [...((R.get(id) || {}).set || [])];
    (await db('member_roles').where({ user_id: u.id })).filter(m => inScope(m.dept_id)).forEach(m => out.depts.push({ dept: deps[m.dept_id], dept_id: m.dept_id, role: rn(m.role_id), role_id: m.role_id, perms: rp(m.role_id), via: 'direct' }));
    const gm = await db('group_members').join('pact_groups', 'pact_groups.id', 'group_members.group_id').where({ user_id: u.id }).select('pact_groups.*');
    out.groups = gm.map(g => ({ id: g.id, name: g.name, dept: g.dept_id ? deps[g.dept_id] : null }));
    if (gm.length) (await db('group_roles').whereIn('group_id', gm.map(g => g.id))).filter(r => inScope(r.dept_id)).forEach(r => out.depts.push({ dept: deps[r.dept_id], dept_id: r.dept_id, role: rn(r.role_id), role_id: r.role_id, perms: rp(r.role_id), via: `group “${gm.find(g => g.id === r.group_id).name}”` }));
    const rows = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').whereNull('docs.deleted_at')
      .where(q => { q.where('doc_people.user_id', u.id); if (gm.length) q.orWhereIn('doc_people.group_id', gm.map(g => g.id)); }).select('doc_people.*', 'docs.title', 'docs.dept_id as doc_dept');
    rows.filter(r => inScope(r.doc_dept)).forEach(r => out.docs.push({ doc_id: r.doc_id, title: r.title, dept: deps[r.doc_dept], role: r.role, label: r.role === 'role' ? rn(r.role_id) : ROLE_LABEL[r.role], perms: r.role === 'role' ? rp(r.role_id) : undefined, parts: J(r.subs, null) ? J(r.subs, []).length : null,
      until: r.ends_on, lapsed: !live(r), restricted: !!r.restricted, via: r.group_id ? `group “${(gm.find(g => g.id === r.group_id) || {}).name}”` : 'direct', flag: FLAG_TEXT(r.flag) }));
    (await db('grants').where({ user_id: u.id, revoked: false })).filter(g => inScope(g.dept_id)).forEach(g => out.grants.push({ dept: deps[g.dept_id], scope: g.scope, until: g.expires_on, lapsed: g.expires_on < today() }));
    for (const d of await db('delegations').whereNull('ended_at').andWhere('ends_on', '>=', today()).where(q => q.where({ approver_id: u.id }).orWhere({ delegate_id: u.id }))) {
      const o = await dlgOut(d);
      if (!scope || (o.dept_id ? scope.includes(o.dept_id) : true)) out.delegations.push(o);
    }
    // RM-23.6: each department permission, and the roles or groups that give it
    out.perms = {};
    out.depts.forEach(d => d.perms.forEach(k => { const m = (out.perms[d.dept] = out.perms[d.dept] || {}); (m[k] = m[k] || []).push(d.via === 'direct' ? d.role : `${d.role}, through ${d.via}`); }));
    (await db('docs').whereNotNull('chain').whereNull('deleted_at')).filter(d => inScope(d.dept_id) && (J(d.chain, { steps: [] }).steps || []).includes(u.id)).forEach(d => out.chains.push({ doc_id: d.id, title: d.title, step: J(d.chain).steps.indexOf(u.id) + 1, of: J(d.chain).steps.length, mode: J(d.chain).mode }));
    return out;
  }
  // Everyone who can see, edit or approve one document, and why.
  async function accessOfDoc(doc) {
    const users = await db('users').where({ active: true }).orderBy('last_name').orderBy('first_name');
    const chain = J(doc.chain, null);
    const out = [];
    let readersAll = 0;
    const dp = await db('departments').where({ id: doc.dept_id }).first();
    for (const u of users) {
      const ctx = await makeCtx(u), acc = docAccess(ctx, doc);
      if (!acc.any) continue;
      const why = [];
      if (u.is_admin) why.push('site admin');
      const R = await roleMap(), rn = id => (R.get(id) || { name: '' }).name;
      const own = (await db('member_roles').where({ user_id: u.id, dept_id: doc.dept_id })).map(m => m.role_id);
      const mem = own.length > 0;
      const from = {}; // permission -> what gives it
      const give = (id, src) => { const r = R.get(id); if (r) r.set.forEach(k => (from[k] = from[k] || []).push(src)); };
      own.forEach(id => { why.push(`${dp.code} ${rn(id)}`); give(id, rn(id)); });
      for (const v of ctx.via[doc.dept_id] || []) {
        const g = await db('pact_groups').where({ id: v.group_id }).first();
        why.push(`${dp.code} ${rn(v.role_id)}, through group “${(g || {}).name}”`); give(v.role_id, `${rn(v.role_id)}, through group “${(g || {}).name}”`);
      }
      const rows = (await db('doc_people').where({ doc_id: doc.id }).where(q => { q.where({ user_id: u.id }); if (ctx.groups.length) q.orWhereIn('group_id', ctx.groups); })).filter(r => live(r));
      for (const r of rows) {
        const lab = r.role === 'role' ? `${rn(r.role_id)} of this document` : `${ROLE_LABEL[r.role]} of this document`;
        why.push(`${lab}${J(r.subs, null) ? ` (${J(r.subs, []).length} subsection${J(r.subs, []).length > 1 ? 's' : ''})` : ''}${r.ends_on ? ` until ${r.ends_on}` : ''}${r.group_id ? ', through a group' : ''}`);
        if (r.role === 'role') give(r.role_id, `${lab}${r.group_id ? ', through a group' : ''}`);
        else (from.read = from.read || []).push(lab);
      }
      if (u.is_admin) PERMS.forEach(p => (from[p.key] = from[p.key] || []).push('site admin'));
      if (!mem && !ctx.via[doc.dept_id] && acc.grant) why.push(`read access to ${dp.code} documents${acc.grant === 'restricted' ? ', with department-only parts' : ''}`);
      acc.delegatedFor.forEach(d => { why.push(`approving for ${d.name} (delegated)`); (from.approve = from.approve || []).push(`delegated by ${d.name}`); });
      if (chain && chain.steps.includes(u.id)) why.push(`approval chain, ${chain.mode === 'order' ? `step ${chain.steps.indexOf(u.id) + 1}` : 'any order'}`);
      if (acc.assignment) why.push('open review');
      const level = acc.approve ? 'approve' : acc.edit ? 'edit' : 'read';
      // with an open document, plain readers are everyone: count them instead of listing
      if (level === 'read' && !why.length && doc.visibility === 'all') { readersAll++; continue; }
      if (!why.length) why.push(doc.visibility === 'all' ? 'published to everyone' : 'reader');
      out.push({ id: u.id, name: u.name, username: u.username, level, restricted: acc.seeRestricted && !acc.onlySubs, why, perms: PERMS.filter(p => from[p.key]).map(p => ({ perm: p.key, from: from[p.key] })) });
    }
    return { doc: { id: doc.id, title: doc.title, dept: dp.code, visibility: doc.visibility, published: !!doc.published_version }, people: out, everyone_reads: readersAll };
  }
  app.get('/api/admin/access', wrap(async (req, res) => {
    const ids = await mustAnyAdmin(req), scope = req.user.is_admin ? null : ids;
    if (req.query.user) {
      const u = await db('users').where({ id: Number(req.query.user) }).first();
      if (!u) fail(404, 'Person not found.');
      return res.json(await accessOfPerson(u, scope));
    }
    if (req.query.doc) {
      const doc = await getDoc(req.query.doc);
      if (scope && !scope.includes(doc.dept_id)) fail(403, 'You can only look at documents in departments you administer.');
      return res.json(await accessOfDoc(doc));
    }
    fail(400, 'Choose a person or a document.');
  }));
  // The access list for audits: one row per thing a person holds, for one department (or all).
  const csvCell = v => { const x = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(x) || /^[=+\-@]/.test(x) ? `"${(/^[=+\-@]/.test(x) ? "'" : '') + x.replace(/"/g, '""')}"` : x; };
  app.get('/api/admin/access.csv', wrap(async (req, res) => {
    const ids = await mustAnyAdmin(req);
    const deptId = req.query.dept ? Number(req.query.dept) : null;
    if (deptId && !ids.includes(deptId)) fail(403, 'You need to be an admin of that department.');
    if (!deptId && !req.user.is_admin) fail(400, 'Choose a department.');
    const scope = deptId ? [deptId] : null;
    const rows = [['Person', 'Last name', 'First name', 'Username', 'Email', 'Account', 'Department', 'Document', 'Access', 'Parts', 'Through', 'Until', 'Note']];
    for (const u of (await db('users')).sort(NM.byLast)) {
      const a = await accessOfPerson(u, scope), base = [u.name, u.last_name || '', u.first_name || '', u.username, u.email || '', u.active ? 'active' : 'turned off'];
      if (!scope && u.is_admin) rows.push([...base, '(all)', '', 'Site admin', '', '', '', '']);
      a.depts.forEach(d => rows.push([...base, d.dept, '', ROLE_WORD[d.role] || d.role, '', d.via, '', '']));
      a.docs.forEach(d => rows.push([...base, d.dept, d.title, d.label + (d.role === 'reader' && d.restricted ? ' (with department-only parts)' : ''), d.parts ? `${d.parts} subsections` : 'whole document', d.via, d.until || '', d.lapsed ? 'ended' : d.flag || '']));
      a.grants.forEach(g => rows.push([...base, g.dept, '', g.scope === 'restricted' ? 'Read access with department-only parts' : 'Read access', '', 'access request', g.until, g.lapsed ? 'ended' : '']));
      a.delegations.filter(d => d.approver_id === u.id).forEach(d => rows.push([...base, d.dept_code || '', d.docs.map(x => x.title).join('; '), `Delegated approval to ${d.delegate}`, d.scope === 'all' ? 'all documents' : d.scope === 'dept' ? 'department' : 'chosen documents', '', `${d.starts_on} to ${d.ends_on}`, d.status]));
      a.delegations.filter(d => d.delegate_id === u.id).forEach(d => rows.push([...base, d.dept_code || '', d.docs.map(x => x.title).join('; '), `Approves for ${d.approver}`, d.scope === 'all' ? 'all documents' : d.scope === 'dept' ? 'department' : 'chosen documents', 'delegation', `${d.starts_on} to ${d.ends_on}`, d.status]));
      a.chains.forEach(c => rows.push([...base, '', c.title, 'Approval chain', '', c.mode === 'order' ? `step ${c.step} of ${c.of}` : `one of ${c.of}`, '', '']));
    }
    const dp = deptId ? await db('departments').where({ id: deptId }).first() : null;
    await audit(req, deptId, 'access.export', dp ? dp.code : 'all', { rows: rows.length - 1 });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="PACT access ${dp ? dp.code : 'all'} ${today()}.csv"`);
    res.send('\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n');
  }));

  /* ----- bulk adding people to a department -----
     Paste "Name, email" lines (or "Name <email>"), or a CSV with name and email columns (username
     and role optional). People already in PACT are matched by email or username and added to the
     department; new accounts need a site admin. preview: true shows what would happen first. */
  function parseList(text) {
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const split = l => { const out = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if ((ch === ',' || ch === '\t' || ch === ';') && !q) { out.push(cur.trim()); cur = ''; } else cur += ch; } out.push(cur.trim()); return out; };
    let head = split(lines[0]).map(h => h.toLowerCase());
    const hasHead = head.includes('email') || head.includes('name') || head.some(h => /^(first|last)( name)?$/.test(h));
    const col = k => head.indexOf(k), colA = (...ks) => { for (const k of ks) { const i = head.indexOf(k); if (i >= 0) return i; } return -1; };
    const fi = colA('first name', 'first', 'first_name', 'given name'), li = colA('last name', 'last', 'last_name', 'surname', 'family name');
    return (hasHead ? lines.slice(1) : lines).slice(0, 500).map(l => {
      const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(l);
      if (m) return { name: m[1].replace(/^"|"$/g, '').trim(), email: m[2].trim(), line: l };
      const c = split(l);
      // RM-47.3: First and Last columns, or one Name column (split at the last space, or "Last, First")
      if (hasHead) return { name: fi >= 0 || li >= 0 ? NM.full(c[fi] || '', c[li] || '') : c[col('name')] || '', first: fi >= 0 ? c[fi] || '' : undefined, last: li >= 0 ? c[li] || '' : undefined, email: c[col('email')] || '', username: col('username') >= 0 ? c[col('username')] : '', role: col('role') >= 0 ? (c[col('role')] || '').toLowerCase() : '', line: l };
      const email = c.find(x => /@/.test(x)) || '', name = c.find(x => x && !/@/.test(x)) || '';
      return { name, email, line: l };
    });
  }
  app.post('/api/admin/depts/:did/bulk', wrap(async (req, res) => {
    const deptId = Number(req.params.did);
    await H.mustAdmin(req, deptId);
    // the default role, and any role named on a line, by key, name or id (RM-23)
    const role = await H.roleFor(String(req.body.role_id || req.body.role || 'viewer'), deptId);
    const R = await roleMap();
    const byName = v => { const t = String(v || '').trim().toLowerCase(); return t ? [...R.values()].find(r => (r.builtin || r.dept_id === null || r.dept_id === deptId) && (r.key === t || r.name.toLowerCase() === t)) : null; };
    const preview = !!req.body.preview, mail = await N.mailSettings(), welcome = !!req.body.send_welcome && mail.enabled;
    const list = parseList(req.body.text);
    if (!list.length) fail(400, 'Paste at least one line: a name and an email address.');
    const out = [], taken = new Set();
    const auth = require('./auth');
    for (const x of list) {
      const lr = byName(x.role) || role;
      const r = { line: x.line, name: x.name, email: (x.email || '').toLowerCase(), role: lr.name, role_id: lr.id };
      if (r.email && !N.validEmail(r.email)) { out.push({ ...r, status: 'error', message: 'That email address doesn’t look right.' }); continue; }
      let u = r.email ? await db('users').whereRaw('lower(email) = ?', [r.email]).first() : null;
      if (!u && x.username) u = await db('users').where({ username: x.username.toLowerCase() }).first();
      if (!u && !r.email) { out.push({ ...r, status: 'error', message: 'Give an email address for someone new.' }); continue; }
      if (u) {
        const m = await db('memberships').where({ user_id: u.id, dept_id: deptId }).first();
        if (m) { out.push({ ...r, name: u.name, username: u.username, status: 'already', message: `Already ${m.role}. Change roles in the table.` }); continue; }
        if (!preview) { try { await H.setRoles(Object.assign(Object.create(req), { bulk: true }), deptId, u.id, [r.role_id]); } catch (e) { out.push({ ...r, name: u.name, username: u.username, status: 'error', message: e.message }); continue; } }
        out.push({ ...r, name: u.name, username: u.username, status: 'added', message: `Has an account; added as ${r.role}` });
        continue;
      }
      if (!req.user.is_admin) { out.push({ ...r, status: 'error', message: 'Not in PACT yet. A site admin creates new accounts.' }); continue; }
      if (!r.name) { out.push({ ...r, status: 'error', message: 'Give the person’s name.' }); continue; }
      const sp = x.first !== undefined || x.last !== undefined ? { first: String(x.first || '').trim(), last: String(x.last || '').trim(), check: '' } : NM.split(r.name);
      if (!sp.first || !sp.last) { out.push({ ...r, status: 'error', message: 'Give the person’s first and last name.' }); continue; }
      r.name = NM.full(sp.first, sp.last); r.check = sp.check || undefined;
      let base = (x.username || r.email.split('@')[0]).toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 60) || 'user', un = base, i = 1;
      while (taken.has(un) || await db('users').where({ username: un }).first()) un = `${base}${++i}`;
      taken.add(un);
      if (preview) { out.push({ ...r, username: un, status: 'new', message: `New account for ${sp.first} ${sp.last} (first ${sp.first}, last ${sp.last})${sp.check ? `. ${sp.check}` : ''}; ${welcome ? 'welcome email' : 'temporary password'}; ${r.role}` }); continue; }
      const pw = require('crypto').randomBytes(welcome ? 24 : 9).toString('base64url');
      const [id] = (await db('users').insert({ username: un, name: r.name.slice(0, 160), first_name: sp.first.slice(0, 80), last_name: sp.last.slice(0, 80), name_check: sp.check || null, email: r.email, pass_hash: auth.hashPassword(pw), is_admin: false, must_change: !welcome, created_at: now() }).returning('id')).map(z => z.id ?? z);
      await audit(req, deptId, 'user.create', un, { bulk: true, welcome: welcome || undefined });
      await H.setRoles(Object.assign(Object.create(req), { bulk: true }), deptId, id, [r.role_id]);
      let sent = false;
      if (welcome) {
        try { const token = await N.makeToken(id, 'welcome', 24 * 7); await N.sendMail([r.email], 'Your new account', [cfg.fill(cfg.get('mail_greeting'), { name: sp.first }), `${req.user.name} set up a PACT account for you. Your username is ${un}.`, 'Use the button below to choose your password. The link works once and lasts 7 days.'], `#welcome-${token}`); sent = true; } catch (e) { /* falls back to a temporary password below */ }
      }
      if (!sent && welcome) { const p2 = require('crypto').randomBytes(9).toString('base64url'); await db('users').where({ id }).update({ pass_hash: auth.hashPassword(p2), must_change: true }); out.push({ ...r, username: un, status: 'created', message: 'Welcome email failed: give them this temporary password', temp_password: p2 }); continue; }
      out.push({ ...r, username: un, status: 'created', message: sent ? 'Welcome email sent' : 'Give them this temporary password', temp_password: sent ? undefined : pw });
    }
    res.json({ preview, results: out });
  }));

  /* ----- flags (RM-21.1 note 6) -----
     A person turned off, or removed from a department, keeps their assignments; they're flagged to
     the approvers to hand to someone else. Nothing is deleted silently. */
  H.flagPerson = async (req, userId, kind, deptId) => {
    const u = await db('users').where({ id: userId }).first();
    let q = db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where('doc_people.user_id', userId).whereNull('docs.deleted_at').whereNull('doc_people.flag');
    if (deptId) q = q.andWhere('docs.dept_id', deptId);
    const rows = await q.select('doc_people.id', 'doc_people.role', 'doc_people.role_id', 'docs.id as doc_id', 'docs.title', 'docs.dept_id');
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
    rows.forEach(r => { const b = (byDoc[r.doc_id] = byDoc[r.doc_id] || { ...r, roles: [], role_ids: [] }); b.roles.push(r.role); b.role_ids.push(r.role_id || null); });
    for (const d of Object.values(byDoc)) {
      const ids = (await N.docMembers({ id: d.doc_id, dept_id: d.dept_id }, 'approve')).filter(id => id !== u.id);
      const R = await roleMap();
      const what = [...new Set(d.roles.map((r, i) => (r === 'chain' ? 'a place in its approval chain' : labelOf({ role: r, role_id: d.role_ids[i] }, R))))].join(', ');
      await N.notify(ids, { cat: 'access', kind: 'people.flag', actor: req.user.id, doc_id: d.doc_id, link: docLink(d.doc_id, 'people'), title: `${why}: hand their ${what} on “${d.title}” to someone else`, body: 'Open the document’s People panel to choose who takes over.' });
      await audit(req, d.dept_id, 'people.flag', `doc:${d.doc_id}`, { who: u.username, roles: d.roles, why });
    }
  }
};
module.exports.ROLE_LABEL = ROLE_LABEL;
