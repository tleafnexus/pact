'use strict';
// RM-26 Read and acknowledge. When publishing, an approver can require that people confirm they've
// read the change (as dispatch centers track for accreditation):
//  - who: the whole department, or chosen roles and groups; with a due date. The list of people is
//    fixed when it's published (ack_people), so later role changes don't rewrite the record.
//  - each person confirms "I have read and understand these changes" once; it can't be undone.
//  - approvers and people managers see who has and hasn't, can remind them, and download a CSV; PACT
//    reminds them two days before it's due and once when it's overdue.
//  - with "ask people who join later" on (per document), someone who joins the department, or a chosen
//    role or group, is asked to acknowledge the newest version that required it.
const { db } = require('./db');
const cfg = require('./cfg');
const N = require('./notify');
const { makeCtx, docAccess, today, J } = require('./access');

const now = () => new Date().toISOString();
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const csvCell = v => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };

// Everyone a requirement covers today: members of the document's department (all of them, or those
// holding one of the chosen roles), and members of the chosen groups; only people who can read it.
async function audience(doc, who) {
  const ids = new Set();
  const roles = (who.roles || []).map(Number), groups = (who.groups || []).map(Number);
  const mr = await db('member_roles').where({ dept_id: doc.dept_id }).select('user_id', 'role_id');
  const gr = await db('group_roles').where({ dept_id: doc.dept_id }).select('group_id', 'role_id');
  const gm = async gids => gids.length ? (await db('group_members').whereIn('group_id', gids).select('user_id')).map(r => r.user_id) : [];
  if (who.all) {
    mr.forEach(m => ids.add(m.user_id));
    (await gm([...new Set(gr.map(g => g.group_id))])).forEach(id => ids.add(id));
  } else {
    mr.filter(m => roles.includes(m.role_id)).forEach(m => ids.add(m.user_id));
    (await gm([...new Set(gr.filter(g => roles.includes(g.role_id)).map(g => g.group_id))])).forEach(id => ids.add(id));
    (await gm(groups)).forEach(id => ids.add(id));
  }
  const users = ids.size ? await db('users').whereIn('id', [...ids]).where({ active: true }) : [];
  const out = [];
  for (const u of users) if (docAccess(await makeCtx(u, { noDelegation: true }), doc).readPublished) out.push(u);
  return out;
}

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc, getDoc, enumLabel, versionState } = H;
  const vlabel = v => enumLabel(v.edition || 1, v.change_no || 0);
  const ackLink = (docId, rid) => `#doc-${docId}-ack-${rid}`;
  const canTrack = acc => acc.approve || acc.people;

  async function whoText(doc, who) {
    if (who.all) return `Everyone in ${(await db('departments').where({ id: doc.dept_id }).first()).code}`;
    const R = (who.roles || []).length ? await db('roles').whereIn('id', who.roles).select('name') : [];
    const G = (who.groups || []).length ? await db('pact_groups').whereIn('id', who.groups).select('name') : [];
    return [...R.map(r => r.name), ...G.map(g => `group “${g.name}”`)].join(', ');
  }
  async function ask(req, doc, rq, users, why) {
    if (!users.length) return;
    await db('ack_people').insert(users.map(u => ({ req_id: rq.id, user_id: u.id, added_at: now(), why: why || null, due_on: why === 'joined' ? rq.due_on : null })));
    await N.notify(users.map(u => u.id), { cat: 'acks', kind: 'ack.required', actor: req ? req.user.id : null, doc_id: doc.id, link: ackLink(doc.id, rq.id),
      title: `Please confirm you’ve read ${rq.label} of “${doc.title}” by ${rq.due_on}`, body: why === 'joined' ? 'You were asked because you joined after it was published.' : null });
  }

  // Called by both publish paths (and the first version) once the new version is saved.
  H.ackAfterPublish = async (req, doc, version) => {
    const a = req.body && req.body.ack;
    if (!a || !a.require) return null;
    const who = { all: !!a.all, roles: (a.roles || []).map(Number).filter(Boolean), groups: (a.groups || []).map(Number).filter(Boolean) };
    if (!who.all && !who.roles.length && !who.groups.length) fail(400, 'Choose who has to acknowledge: the whole department, or at least one role or group.');
    const due = isDate(a.due_on) && a.due_on >= today() ? a.due_on : addDays(today(), cfg.get('ack_days'));
    const v = await db('doc_versions').where({ doc_id: doc.id, version }).first();
    const fresh = await getDoc(doc.id);
    const [id] = await db('ack_reqs').insert({ doc_id: doc.id, version, who: JSON.stringify(who), due_on: due, created_by: req.user.id, created_at: now(), label: vlabel(v) });
    if (a.onboard !== undefined) await db('docs').where({ id: doc.id }).update({ ack_onboard: !!a.onboard });
    const rq = await db('ack_reqs').where({ id }).first();
    const users = await audience(fresh, who);
    await ask(req, fresh, rq, users);
    await audit(req, doc.dept_id, 'ack.require', `doc:${doc.id}`, { version, who: await whoText(fresh, who), due_on: due, people: users.length });
    return { id, people: users.length, due_on: due };
  };

  // Who can be asked, for the publish dialog.
  app.get('/api/docs/:id/ack-options', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!acc.approve) fail(403, 'Only approvers can require acknowledgment.');
    const mr = await db('member_roles').where({ dept_id: doc.dept_id }).select('user_id', 'role_id');
    const gr = await db('group_roles').where({ dept_id: doc.dept_id }).select('group_id', 'role_id');
    for (const g of gr) (await db('group_members').where({ group_id: g.group_id }).select('user_id')).forEach(m => mr.push({ user_id: m.user_id, role_id: g.role_id }));
    const roles = await db('roles').where(q => q.where({ dept_id: doc.dept_id }).orWhereNull('dept_id')).orderBy('id');
    const groups = await db('pact_groups').where(q => q.where({ dept_id: doc.dept_id }).orWhereNull('dept_id')).orderBy('name');
    const gsize = {}; if (groups.length) (await db('group_members').whereIn('group_id', groups.map(g => g.id))).forEach(m => { gsize[m.group_id] = (gsize[m.group_id] || 0) + 1; });
    res.json({ everyone: (await audience(doc, { all: true })).length, onboard: !!doc.ack_onboard,
      roles: roles.map(r => ({ id: r.id, name: r.name, count: new Set(mr.filter(m => m.role_id === r.id).map(m => m.user_id)).size })).filter(r => r.count),
      groups: groups.map(g => ({ id: g.id, name: g.name, count: gsize[g.id] || 0 })) });
  }));

  // What I've been asked to acknowledge.
  async function mine(u) {
    const rows = await db('ack_people').join('ack_reqs', 'ack_reqs.id', 'ack_people.req_id').join('docs', 'docs.id', 'ack_reqs.doc_id').whereNull('docs.deleted_at').whereNull('docs.archived_at')
      .where('ack_people.user_id', u.id).select('ack_reqs.*', 'docs.title', 'ack_people.acked_at', 'ack_people.due_on as my_due');
    return rows.map(r => { const due = r.my_due || r.due_on; return { id: r.id, doc_id: r.doc_id, title: r.title, version: r.version, label: r.label, due_on: due, acked_at: r.acked_at, overdue: !r.acked_at && due < today() }; });
  }
  H.acksOf = mine;
  app.get('/api/acks/mine', wrap(async (req, res) => { const u = need(req); if (!req.viewAs) await syncJoiners(u); res.json(await mine(u)); }));

  // One requirement, for the person acknowledging it.
  app.get('/api/acks/:rid', wrap(async (req, res) => {
    const u = need(req);
    const rq = await db('ack_reqs').where({ id: Number(req.params.rid) }).first();
    const me = rq && await db('ack_people').where({ req_id: rq.id, user_id: u.id }).first();
    if (!me) fail(404, 'You weren’t asked to acknowledge that.');
    const doc = await getDoc(rq.doc_id);
    res.json({ id: rq.id, doc_id: rq.doc_id, title: doc.title, version: rq.version, label: rq.label, due_on: me.due_on || rq.due_on, acked_at: me.acked_at, newer: (doc.published_version || 0) > rq.version });
  }));

  // "I have read and understand these changes". Once, and it can't be undone.
  app.post('/api/acks/:rid', wrap(async (req, res) => {
    const u = need(req);
    const rq = await db('ack_reqs').where({ id: Number(req.params.rid) }).first();
    const me = rq && await db('ack_people').where({ req_id: rq.id, user_id: u.id }).first();
    if (!me) fail(404, 'You weren’t asked to acknowledge that.');
    if (me.acked_at) return res.json({ ok: true, acked_at: me.acked_at, already: true });
    if (req.body.confirm !== true) fail(400, 'Confirm that you have read and understand these changes.');
    const doc = await getDoc(rq.doc_id);
    const { acc } = await ctxDoc(req, rq.doc_id);
    if (!acc.readPublished) fail(403, 'You can’t read this document any more, so it can’t be acknowledged. Ask the department.');
    const at = now();
    await db('ack_people').where({ req_id: rq.id, user_id: u.id }).whereNull('acked_at').update({ acked_at: at, acked_name: u.name });
    await audit(req, doc.dept_id, 'ack.done', `doc:${doc.id}`, { version: rq.version, label: rq.label });
    res.json({ ok: true, acked_at: at });
  }));

  // For approvers and people managers: every requirement on a document, and who has and hasn't.
  async function tracker(doc) {
    const reqs = await db('ack_reqs').where({ doc_id: doc.id }).orderBy('id', 'desc');
    const out = [];
    for (const rq of reqs) {
      const ppl = await db('ack_people').join('users', 'users.id', 'ack_people.user_id').where({ req_id: rq.id }).orderBy('users.last_name').orderBy('users.first_name')
        .select('users.id', 'users.name', 'users.username', 'users.active', 'ack_people.acked_at', 'ack_people.acked_name', 'ack_people.added_at', 'ack_people.why', 'ack_people.due_on');
      const by = await db('users').where({ id: rq.created_by }).first();
      out.push({ id: rq.id, version: rq.version, label: rq.label, due_on: rq.due_on, created_at: rq.created_at, by: by ? by.name : '', who: await whoText(doc, J(rq.who, {})),
        done: ppl.filter(p => p.acked_at).length, total: ppl.length, overdue: rq.due_on < today(),
        people: ppl.map(p => ({ id: p.id, name: p.acked_name || p.name, username: p.username, active: !!p.active, acked_at: p.acked_at, joined: p.why === 'joined', added_at: p.added_at, due_on: p.due_on || rq.due_on, overdue: !p.acked_at && (p.due_on || rq.due_on) < today() })) });
    }
    return out;
  }
  app.get('/api/docs/:id/acks', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!canTrack(acc)) fail(403, 'Only approvers and people managers can see who has acknowledged.');
    res.json({ onboard: !!doc.ack_onboard, reqs: await tracker(doc) });
  }));
  app.get('/api/docs/:id/acks.csv', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!canTrack(acc)) fail(403, 'Only approvers and people managers can see who has acknowledged.');
    const dept = await db('departments').where({ id: doc.dept_id }).first();
    const rows = [['Document', 'Department', 'Version', 'Required of', 'Due', 'Name', 'Username', 'Acknowledged', 'Asked']];
    for (const rq of await tracker(doc)) for (const p of rq.people) rows.push([doc.title, dept.code, rq.label, rq.who, p.due_on, p.name, p.username, p.acked_at || (p.overdue ? 'Not yet (overdue)' : 'Not yet'), p.joined ? `${p.added_at.slice(0, 10)} (joined later)` : p.added_at.slice(0, 10)]);
    await audit(req, doc.dept_id, 'ack.export', `doc:${doc.id}`, { rows: rows.length - 1 });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${String(doc.title).replace(/[^\w .-]+/g, '').slice(0, 80)} acknowledgments ${today()}.csv"`);
    res.send('\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n'));
  }));
  app.post('/api/docs/:id/acks/:rid/remind', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!canTrack(acc)) fail(403, 'Only approvers and people managers can send reminders.');
    const rq = await db('ack_reqs').where({ id: Number(req.params.rid), doc_id: doc.id }).first();
    if (!rq) fail(404, 'That requirement is gone.');
    const ids = (await db('ack_people').join('users', 'users.id', 'ack_people.user_id').where({ req_id: rq.id, 'users.active': true }).whereNull('acked_at').select('user_id')).map(r => r.user_id);
    await N.notify(ids, { cat: 'acks', kind: 'ack.remind', actor: req.user.id, doc_id: doc.id, link: ackLink(doc.id, rq.id),
      title: `Reminder: please confirm you’ve read ${rq.label} of “${doc.title}”${rq.due_on < today() ? ` (it was due ${rq.due_on})` : ` by ${rq.due_on}`}` });
    await audit(req, doc.dept_id, 'ack.remind', `doc:${doc.id}`, { version: rq.version, people: ids.length });
    res.json({ ok: true, reminded: ids.length });
  }));
  app.put('/api/docs/:id/ack-onboard', wrap(async (req, res) => {
    const { doc, acc } = await ctxDoc(req, req.params.id);
    if (!acc.approve) fail(403, 'Only approvers can change this.');
    await db('docs').where({ id: doc.id }).update({ ack_onboard: !!req.body.on });
    await audit(req, doc.dept_id, 'ack.onboard', `doc:${doc.id}`, { on: !!req.body.on });
    if (req.body.on) await syncDoc(await getDoc(doc.id));
    res.json({ ok: true });
  }));

  // RM-26.4: people who joined since (the department, or a chosen role or group) are asked to acknowledge
  // the newest version that required it, on documents with "ask people who join later" on.
  async function syncDoc(doc) {
    if (!doc || doc.deleted_at || !doc.ack_onboard) return 0;
    const rq = await db('ack_reqs').where({ doc_id: doc.id }).orderBy('version', 'desc').orderBy('id', 'desc').first();
    if (!rq) return 0;
    const have = new Set((await db('ack_people').where({ req_id: rq.id }).select('user_id')).map(r => r.user_id));
    const fresh = (await audience(doc, J(rq.who, {}))).filter(u => !have.has(u.id));
    // they get the full time to do it
    const due = rq.due_on < addDays(today(), cfg.get('ack_days')) ? addDays(today(), cfg.get('ack_days')) : rq.due_on;
    if (fresh.length) await ask(null, doc, { ...rq, due_on: due }, fresh, 'joined');
    return fresh.length;
  }
  async function syncJoiners(u) {
    const docs = await db('docs').where({ ack_onboard: true }).whereNull('deleted_at').whereNull('archived_at');
    for (const d of docs) {
      const rq = await db('ack_reqs').where({ doc_id: d.id }).orderBy('version', 'desc').orderBy('id', 'desc').first();
      if (!rq || await db('ack_people').where({ req_id: rq.id, user_id: u.id }).first()) continue;
      if ((await audience(d, J(rq.who, {}))).some(x => x.id === u.id)) await ask(null, d, { ...rq, due_on: rq.due_on < addDays(today(), cfg.get('ack_days')) ? addDays(today(), cfg.get('ack_days')) : rq.due_on }, [u], 'joined');
    }
  }
  H.ackSyncJoiners = syncJoiners;

  // Scheduled: new joiners, and reminders two days before it's due and once when it's overdue.
  H.ackTick = async () => {
    for (const d of await db('docs').where({ ack_onboard: true }).whereNull('deleted_at').whereNull('archived_at')) await syncDoc(d);
    const t = today();
    const open = await db('ack_people').join('ack_reqs', 'ack_reqs.id', 'ack_people.req_id').join('docs', 'docs.id', 'ack_reqs.doc_id').whereNull('docs.deleted_at').whereNull('docs.archived_at').whereNull('ack_people.acked_at')
      .select('ack_people.user_id', 'ack_people.req_id', 'ack_people.added_at', 'ack_people.due_on as my_due', 'ack_reqs.due_on as req_due', 'ack_reqs.label', 'ack_reqs.doc_id', 'docs.title');
    for (const a of open) {
      a.due_on = a.my_due || a.req_due;
      const base = { cat: 'acks', doc_id: a.doc_id, link: ackLink(a.doc_id, a.req_id) };
      if (a.due_on >= t && a.due_on <= addDays(t, cfg.get('ack_soon_days')) && a.added_at.slice(0, 10) < t) await N.once(`ack-soon:${a.req_id}:${a.user_id}`, () => N.notify(a.user_id, { ...base, kind: 'ack.due', title: `Please confirm you’ve read ${a.label} of “${a.title}”: due ${a.due_on === t ? 'today' : a.due_on}` }));
      if (a.due_on < t) await N.once(`ack-late:${a.req_id}:${a.user_id}`, () => N.notify(a.user_id, { ...base, kind: 'ack.overdue', title: `Overdue: please confirm you’ve read ${a.label} of “${a.title}” (it was due ${a.due_on})` }));
    }
  };
}

module.exports = { mount, audience };
