'use strict';
// RM-46 Removing departments. A department that ever published anything holds county records (RM-32),
// so removal has two paths:
//  - delete: only for a department with no document that was ever published. Its drafts and
//    never-published documents are non-records (RM-32.3) and go with it; people keep their accounts.
//  - retire: it leaves pickers, lists, the dashboard and new-document choices; its live documents are
//    archived (RM-32.4) with the retirement date and reason; members lose their roles there. Its
//    documents stay on the Archived list. A retired department can be brought back.
// Before either, documents can be moved to another department (a merger or reorganization), keeping
// their full history; the receiving department's roles apply from then on.
const { db } = require('./db');
const { J, today } = require('./access');

const now = () => new Date().toISOString();

function mount(app, H) {
  const { wrap, need, fail, str, audit, isDate } = H;
  const siteAdmin = req => { need(req); if (!req.user.is_admin) fail(403, 'Only site admins can remove, retire or reorganize departments.'); };
  async function dept(id) { const d = await db('departments').where({ id: Number(id) }).first(); if (!d) fail(404, 'Department not found.'); return d; }

  // What removing it would touch.
  async function summary(d) {
    const docs = await db('docs').where({ dept_id: d.id }).select('id', 'title', 'published_version', 'archived_at', 'deleted_at', 'non_record');
    const ever = docs.filter(x => x.published_version);
    const cnt = async (t, w) => Number((await db(t).where(w).count({ n: '*' }))[0].n);
    const members = await db('member_roles').where({ dept_id: d.id }).distinct('user_id');
    const docIds = docs.map(x => x.id);
    return {
      id: d.id, code: d.code, name: d.name, retired: d.retired_at ? { at: d.retired_at, reason: d.retire_reason || '' } : null,
      docs: docs.length, published: ever.length, live: ever.filter(x => !x.archived_at && !x.deleted_at).length, never: docs.length - ever.length,
      records: ever.filter(x => !x.non_record).length,
      can_delete: !ever.some(x => !x.non_record),
      members: members.length, groups: await cnt('pact_groups', { dept_id: d.id }), group_roles: await cnt('group_roles', { dept_id: d.id }),
      roles: await cnt('roles', { dept_id: d.id }), types: await cnt('doc_types', { dept_id: d.id }),
      grants: await cnt('grants', { dept_id: d.id }), requests: await cnt('access_requests', { dept_id: d.id }),
      delegations: Number((await db('delegations').where({ dept_id: d.id }).whereNull('ended_at').count({ n: '*' }))[0].n),
      chains: docIds.length ? (await db('docs').whereIn('id', docIds).whereNotNull('chain').whereNull('archived_at').count({ n: '*' }))[0].n : 0,
      experts: docIds.length ? Number((await db('doc_people').whereIn('doc_id', docIds).where({ role: 'expert' }).count({ n: '*' }))[0].n) : 0,
      holds: docIds.length ? Number((await db('legal_holds').whereIn('doc_id', docIds).whereNull('lifted_at').count({ n: '*' }))[0].n) : 0,
      liaison: !!d.records_liaison, header: !!d.header_default, logo: !!d.logo_at, union: !!d.union_shop || J(d.union_ids, []).length > 0,
      list: docs.filter(x => !x.deleted_at).map(x => ({ id: x.id, title: x.title, published: !!x.published_version, archived: !!x.archived_at })),
    };
  }
  // A document's other events for History: moves between departments (RM-46.2), archiving and records
  // actions (RM-32). Names as they were at the time (RM-47.4).
  const EVENTS = { 'doc.move': 'Moved', 'doc.archive': 'Archived', 'doc.unarchive': 'Brought back', 'doc.non_record': 'Marked Non-record', 'doc.record': 'Marked a county record', 'doc.retention': 'Retention rule changed', 'doc.hold': 'Legal hold placed', 'doc.hold_lift': 'Legal hold lifted' };
  app.get('/api/docs/:id/events', wrap(async (req, res) => {
    const { doc, acc } = await H.ctxDoc(req, req.params.id);
    if (!acc.member && !acc.archive) return res.json([]);
    const rows = await db('audit').where({ target: `doc:${doc.id}` }).whereIn('action', Object.keys(EVENTS)).orderBy('id', 'desc');
    const NA = await H.nameHist(rows.map(r => r.user_id));
    res.json(rows.map(r => { const d = J(r.detail, {}); return { at: r.at, what: EVENTS[r.action], by: NA(r.user_id, r.at),
      text: r.action === 'doc.move' ? `from ${d.from} to ${d.to}${d.reason ? `: ${d.reason}` : ''}` : r.action === 'doc.archive' ? `no longer in effect from ${d.on}: ${d.reason || ''}` : d.reason || d.note || d.ref || '' }; }));
  }));
  app.get('/api/admin/depts/:id/removal', wrap(async (req, res) => { siteAdmin(req); res.json(await summary(await dept(req.params.id))); }));

  // Move documents to another department (RM-46.2), keeping everything about them.
  app.post('/api/admin/depts/:id/move', wrap(async (req, res) => {
    siteAdmin(req);
    const from = await dept(req.params.id), to = await dept(req.body.to);
    if (to.id === from.id) fail(400, 'Pick another department to move them to.');
    if (to.retired_at) fail(400, `${to.code} is retired. Bring it back first.`);
    let ids = Array.isArray(req.body.doc_ids) ? req.body.doc_ids.map(Number) : null;
    const all = await db('docs').where({ dept_id: from.id }).select('id', 'title', 'type');
    const docs = req.body.all ? all : all.filter(x => ids && ids.includes(x.id));
    if (!docs.length) fail(400, 'Pick at least one document to move.');
    const reason = str(req.body.reason, 500);
    await db.transaction(async trx => {
      for (const x of docs) {
        await trx('docs').where({ id: x.id }).update({ dept_id: to.id });
        await trx('assignments').where({ doc_id: x.id }).update({ dept_id: to.id });
      }
    });
    for (const x of docs) await audit(req, to.id, 'doc.move', `doc:${x.id}`, { title: x.title, from: from.code, to: to.code, reason: reason || undefined });
    await audit(req, from.id, 'dept.move_docs', `dept:${from.id}`, { to: to.code, count: docs.length, reason: reason || undefined });
    res.json({ ok: true, moved: docs.length });
  }));

  // Delete (RM-46.1): only a department with no county records.
  app.delete('/api/admin/depts/:id', wrap(async (req, res) => {
    siteAdmin(req);
    const d = await dept(req.params.id), s = await summary(d);
    if (String(req.body.confirm || '').trim().toUpperCase() !== d.code.toUpperCase()) fail(400, 'Type the department’s code to confirm.');
    if (!s.can_delete) fail(409, `${d.code} has ${s.records} published document${s.records === 1 ? '' : 's'}, which ${s.records === 1 ? 'is a county record' : 'are county records'}. Move ${s.records === 1 ? 'it' : 'them'} to another department, or retire ${d.code} instead.`);
    if (s.holds) fail(409, 'A document in this department is on legal hold.');
    if ((await db('departments').count({ n: '*' }))[0].n <= 1) fail(409, 'PACT needs at least one department.');
    const docs = await db('docs').where({ dept_id: d.id });
    for (const x of docs) await H.purgeDoc(x, req);
    await db.transaction(async trx => {
      const groups = (await trx('pact_groups').where({ dept_id: d.id }).select('id')).map(g => g.id);
      if (groups.length) { await trx('group_members').whereIn('group_id', groups).del(); await trx('group_roles').whereIn('group_id', groups).del(); await trx('pact_groups').whereIn('id', groups).del(); }
      await trx('group_roles').where({ dept_id: d.id }).del();
      await trx('member_roles').where({ dept_id: d.id }).del();
      await trx('memberships').where({ dept_id: d.id }).del();
      const roles = (await trx('roles').where({ dept_id: d.id }).select('id')).map(r => r.id);
      if (roles.length) { await trx('member_roles').whereIn('role_id', roles).del(); await trx('group_roles').whereIn('role_id', roles).del(); await trx('roles').whereIn('id', roles).del(); }
      await trx('doc_types').where({ dept_id: d.id }).del();
      await trx('grants').where({ dept_id: d.id }).del();
      await trx('access_requests').where({ dept_id: d.id }).del();
      await trx('delegations').where({ dept_id: d.id }).del();
      await trx('departments').where({ id: d.id }).del();
    });
    await audit(req, null, 'dept.delete', d.code, { name: d.name, docs: s.docs, members: s.members });
    res.json({ ok: true });
  }));

  // Retire (RM-46.3): for a department that holds records and isn't moving them.
  app.post('/api/admin/depts/:id/retire', wrap(async (req, res) => {
    siteAdmin(req);
    const d = await dept(req.params.id);
    if (d.retired_at) fail(409, `${d.code} is already retired.`);
    if (String(req.body.confirm || '').trim().toUpperCase() !== d.code.toUpperCase()) fail(400, 'Type the department’s code to confirm.');
    const reason = str(req.body.reason, 1000), on = String(req.body.on || today());
    if (!reason) fail(400, 'Say why it’s being retired (merged into, split, closed).');
    if (!isDate(on) || on > today()) fail(400, 'Give the date it stopped, today or earlier.');
    if ((await db('departments').whereNull('retired_at').count({ n: '*' }))[0].n <= 1) fail(409, 'PACT needs at least one department in use.');
    const live = await db('docs').where({ dept_id: d.id }).whereNull('deleted_at').whereNull('archived_at').whereNotNull('published_version');
    const at = now();
    await db.transaction(async trx => {
      for (const x of live) await trx('docs').where({ id: x.id }).update({ archived_at: at, archived_on: on, archived_by: req.user.id, archive_reason: `${d.code} retired: ${reason}` });
      await trx('member_roles').where({ dept_id: d.id }).del();
      await trx('memberships').where({ dept_id: d.id }).del();
      await trx('group_roles').where({ dept_id: d.id }).del();
      await trx('delegations').where({ dept_id: d.id }).whereNull('ended_at').update({ ended_at: at, ended_by: req.user.id });
      await trx('departments').where({ id: d.id }).update({ retired_at: at, retired_by: req.user.id, retire_reason: reason });
    });
    for (const x of live) await audit(req, d.id, 'doc.archive', `doc:${x.id}`, { title: x.title, on, reason: `${d.code} retired: ${reason}` });
    await audit(req, d.id, 'dept.retire', d.code, { reason, on, archived: live.length });
    res.json({ ok: true, archived: live.length });
  }));
  app.post('/api/admin/depts/:id/unretire', wrap(async (req, res) => {
    siteAdmin(req);
    const d = await dept(req.params.id);
    if (!d.retired_at) fail(409, `${d.code} isn’t retired.`);
    const reason = str(req.body.reason, 1000);
    if (!reason) fail(400, 'Say why it’s being brought back.');
    await db('departments').where({ id: d.id }).update({ retired_at: null, retired_by: null, retire_reason: null });
    await audit(req, d.id, 'dept.unretire', d.code, { reason });
    res.json({ ok: true });
  }));
}
module.exports = { mount };
