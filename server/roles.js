'use strict';
// RM-23 roles: built-in presets and custom roles, people holding several roles in a department,
// and the safeguards around giving them. Permission checks themselves are in access.js.
const { db } = require('./db');
const { PERMS, KEYS, clean, summary } = require('./perms');
const { makeCtx, roleMap, rolesChanged, deptPerms, deptsWith } = require('./access');
const N = require('./notify');

const article = name => (/^[aeiou]/i.test(name) ? 'an' : 'a');
// "an editor", "an approver", "a Training approver": how a role reads in a sentence.
const roleWords = r => (r.builtin ? `${article(r.name)} ${r.name.toLowerCase()}` : `${article(r.name)} ${r.name}`);

module.exports = function mount(app, H) {
  const { wrap, need, fail, str, now, audit } = H;

  // Roles that can be used in a department: the built-in ones, county-wide ones and its own.
  const usableIn = (r, deptId) => r.builtin || r.dept_id === null || r.dept_id === deptId;
  async function roleFor(idOrKey, deptId) {
    const R = await roleMap();
    const r = typeof idOrKey === 'string' && !/^\d+$/.test(idOrKey) ? [...R.values()].find(x => x.key === idOrKey) : R.get(Number(idOrKey));
    if (!r || (deptId && !usableIn(r, deptId))) fail(400, 'That role doesn’t exist here.');
    return r;
  }
  H.roleFor = roleFor;
  H.roleWords = roleWords;
  // Safeguard: nobody gives, takes away, creates or edits a role with a permission they don't hold.
  const beyond = (mine, role) => [...role.set].filter(p => !mine.has(p));
  function within(req, mine, role, verb) {
    if (req.user.is_admin) return;
    const over = beyond(mine, role);
    if (over.length) fail(403, `You can’t ${verb} “${role.name}”: it includes ${over.map(k => PERMS.find(p => p.key === k).label.toLowerCase()).join('; ')}, which you don’t have yourself.`);
  }
  H.within = within;

  // Who in a department holds People and access through their own roles (groups don't count: a
  // department must always have a named person who can manage it).
  async function peopleKeepers(deptId, except) {
    const R = await roleMap();
    const rows = await db('member_roles').join('users', 'users.id', 'member_roles.user_id').where({ 'member_roles.dept_id': deptId, 'users.active': true }).select('member_roles.user_id', 'member_roles.role_id');
    return [...new Set(rows.filter(r => R.get(r.role_id) && R.get(r.role_id).set.has('people') && !(except && except(r))).map(r => r.user_id))];
  }

  // One person's roles in one department: the whole set (an empty set removes them from it).
  // Used for one person, in bulk, by bulk add and at setup. Returns true if anything changed.
  async function setRoles(req, deptId, userId, roleIds, opts = {}) {
    const R = await roleMap();
    const want = [...new Set(roleIds.map(Number))];
    for (const id of want) await roleFor(id, deptId);
    const had = (await db('member_roles').where({ user_id: userId, dept_id: deptId })).map(r => r.role_id);
    const add = want.filter(id => !had.includes(id)), drop = had.filter(id => !want.includes(id));
    if (!add.length && !drop.length && !opts.always) return false;
    if (!opts.system) {
      if (!req.user.is_admin && userId === req.user.id) fail(400, 'You can’t change your own roles. Ask someone else with People and access.');
      const mine = deptPerms(await makeCtx(req.user, { noDelegation: true }), deptId);
      for (const id of add) within(req, mine, R.get(id), 'give');
      for (const id of drop) within(req, mine, R.get(id), 'take away');
      // every department keeps at least one person with People and access
      if (drop.some(id => R.get(id).set.has('people')) && !want.some(id => R.get(id).set.has('people'))) {
        const left = await peopleKeepers(deptId, r => r.user_id === userId);
        if (!left.length) fail(409, 'This is the last person in the department with People and access. Give that to someone else first.');
      }
    }
    await db.transaction(async trx => {
      if (drop.length) await trx('member_roles').where({ user_id: userId, dept_id: deptId }).whereIn('role_id', drop).del();
      for (const id of add) await trx('member_roles').insert({ user_id: userId, dept_id: deptId, role_id: id, added_by: req.user ? req.user.id : null, added_at: now() });
      // memberships stays as "in the department", with a one-word summary for older reads
      await trx('memberships').where({ user_id: userId, dept_id: deptId }).del();
      if (want.length) { const set = new Set(); want.forEach(id => R.get(id).set.forEach(p => set.add(p))); await trx('memberships').insert({ user_id: userId, dept_id: deptId, role: summary(set) }); }
    });
    if (!had.length && want.length) await H.unflagPerson(userId, null, deptId);
    if (had.length && !want.length && !opts.system) await H.flagPerson(req, userId, null, deptId);
    if (opts.system) return true;
    const u = await db('users').where({ id: userId }).first(), dp = await db('departments').where({ id: deptId }).first();
    const names = ids => ids.map(id => R.get(id).name);
    await audit(req, deptId, 'role.change', u ? u.username : `user:${userId}`, { roles: names(want), added: add.length ? names(add) : undefined, removed: drop.length ? names(drop) : undefined, bulk: req.bulk || undefined, role: want.length ? undefined : 'none' });
    const title = !want.length ? `You were removed from ${dp.code}` : want.length === 1 && !opts.multi ? `Your role in ${dp.code} is now ${R.get(want[0]).name.toLowerCase()}` : `Your roles in ${dp.code} are now ${names(want).join(', ')}`;
    await N.notify(userId, { cat: 'access', kind: 'role.changed', actor: req.user.id, link: '#home', title, body: add.length || drop.length ? [add.length ? `Added: ${names(add).join(', ')}.` : '', drop.length ? `Removed: ${names(drop).join(', ')}.` : ''].filter(Boolean).join(' ') : null });
    return true;
  }
  H.setRoles = setRoles;

  /* ----- the roles of a department, with a permission grid and who holds each (RM-23.6) ----- */
  async function rolesOut(req, deptId) {
    const R = await roleMap();
    const mine = deptId ? deptPerms(await makeCtx(req.user, { noDelegation: true }), deptId) : null;
    const list = [...R.values()].filter(r => (deptId ? usableIn(r, deptId) : r.builtin || r.dept_id === null));
    const holders = {};
    if (deptId) {
      (await db('member_roles').join('users', 'users.id', 'member_roles.user_id').where({ 'member_roles.dept_id': deptId }).select('member_roles.role_id', 'users.id', 'users.name', 'users.active'))
        .forEach(h => (holders[h.role_id] = holders[h.role_id] || []).push({ id: h.id, name: h.name, active: !!h.active }));
      (await db('group_roles').join('pact_groups', 'pact_groups.id', 'group_roles.group_id').where({ 'group_roles.dept_id': deptId }).select('group_roles.role_id', 'pact_groups.id', 'pact_groups.name'))
        .forEach(h => (holders[h.role_id] = holders[h.role_id] || []).push({ group_id: h.id, name: h.name }));
    }
    const docs = {};
    (await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where({ 'doc_people.role': 'role' }).whereNull('docs.deleted_at').modify(q => { if (deptId) q.where('docs.dept_id', deptId); }).select('doc_people.role_id'))
      .forEach(x => { docs[x.role_id] = (docs[x.role_id] || 0) + 1; });
    const order = ['viewer', 'editor', 'approver', 'access', 'admin'];
    list.sort((a, b) => (a.builtin === b.builtin ? (a.builtin ? order.indexOf(a.key) - order.indexOf(b.key) : a.name.localeCompare(b.name)) : a.builtin ? -1 : 1));
    return list.map(r => ({ id: r.id, key: r.key, name: r.name, description: r.description, builtin: r.builtin, scope: r.builtin ? 'built-in' : r.dept_id ? 'department' : 'county', dept_id: r.dept_id,
      perms: [...r.set], holders: holders[r.id] || [], doc_roles: docs[r.id] || 0,
      can_give: req.user.is_admin || (mine ? !beyond(mine, r).length : false),
      can_edit: !r.builtin && (req.user.is_admin || (!!r.dept_id && mine && mine.has('people') && !beyond(mine, r).length)) }));
  }
  H.rolesOut = rolesOut;
  app.get('/api/roles', wrap(async (req, res) => {
    const u = need(req);
    let deptId = req.query.dept ? Number(req.query.dept) : null;
    // for a document's People panel: roles usable on it, and which this person may give
    if (req.query.doc) {
      const { doc, acc } = await H.managed(req, req.query.doc);
      const R = await roleMap();
      const out = [...R.values()].filter(r => usableIn(r, doc.dept_id)).map(r => ({ id: r.id, key: r.key, name: r.name, description: r.description, builtin: r.builtin, perms: [...r.set], can_give: u.is_admin || !beyond(acc.perms, r).length }));
      const order = ['viewer', 'editor', 'approver', 'access', 'admin'];
      out.sort((a, b) => (a.builtin === b.builtin ? (a.builtin ? order.indexOf(a.key) - order.indexOf(b.key) : a.name.localeCompare(b.name)) : a.builtin ? -1 : 1));
      return res.json({ perms: PERMS, roles: out });
    }
    if (deptId) {
      const ctx = await makeCtx(u, { noDelegation: true });
      if (!u.is_admin && !(ctx.roleIds[deptId] || []).length) fail(403, 'You aren’t in that department.');
    } else if (!u.is_admin && !(await deptsWith(await makeCtx(u), 'people')).length) fail(403, 'Only people with People and access can see the county’s roles.');
    res.json({ perms: PERMS, roles: await rolesOut(req, deptId) });
  }));
  async function mayEditRoles(req, deptId) {
    if (req.user.is_admin) return null;
    if (!deptId) fail(403, 'Only site admins can create or change county-wide roles.');
    const mine = deptPerms(await makeCtx(req.user, { noDelegation: true }), deptId);
    if (!mine.has('people')) fail(403, 'You need People and access in that department to manage its roles.');
    return mine;
  }
  function checkRole(b) {
    const name = str(b.name, 80);
    if (!name) fail(400, 'Name the role.');
    const perms = clean(b.perms);
    if (!perms.length) fail(400, 'Tick at least one permission.');
    return { name, description: str(b.description, 500) || null, perms };
  }
  app.post('/api/roles', wrap(async (req, res) => {
    need(req);
    const deptId = req.body.dept_id ? Number(req.body.dept_id) : null;
    if (deptId && !(await db('departments').where({ id: deptId }).first())) fail(404, 'Department not found.');
    const mine = await mayEditRoles(req, deptId);
    const o = checkRole(req.body);
    if (mine) within(req, mine, { name: o.name, set: new Set(o.perms) }, 'create');
    const R = await roleMap();
    if ([...R.values()].some(r => r.name.toLowerCase() === o.name.toLowerCase() && (r.builtin || r.dept_id === deptId || r.dept_id === null || deptId === null))) fail(409, 'There’s already a role with that name.');
    const [id] = (await db('roles').insert({ ...o, perms: JSON.stringify(o.perms), dept_id: deptId, builtin: false, created_by: req.user.id, created_at: now() }).returning('id')).map(r => r.id ?? r);
    rolesChanged();
    await audit(req, deptId, 'role.create', `role:${id}`, { name: o.name, perms: o.perms, county: deptId ? undefined : true });
    res.json({ id });
  }));
  // Who holds a role, everywhere: people, groups and document roles.
  async function holdersOf(roleId) {
    const people = await db('member_roles').join('users', 'users.id', 'member_roles.user_id').join('departments', 'departments.id', 'member_roles.dept_id').where({ role_id: roleId }).select('users.id', 'users.name', 'departments.code', 'member_roles.dept_id');
    const groups = await db('group_roles').join('pact_groups', 'pact_groups.id', 'group_roles.group_id').where({ 'group_roles.role_id': roleId }).select('pact_groups.id', 'pact_groups.name', 'group_roles.dept_id');
    const docs = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where({ 'doc_people.role': 'role', 'doc_people.role_id': roleId }).select('doc_people.user_id', 'doc_people.group_id', 'docs.title', 'docs.dept_id');
    return { people, groups, docs };
  }
  app.put('/api/roles/:rid', wrap(async (req, res) => {
    need(req);
    const R = await roleMap(), r = R.get(Number(req.params.rid));
    if (!r) fail(404, 'Role not found.');
    if (r.builtin) fail(400, 'Built-in roles can’t be changed. Make a new role instead.');
    const mine = await mayEditRoles(req, r.dept_id);
    if (mine) within(req, mine, r, 'change');
    const o = checkRole({ name: req.body.name ?? r.name, description: req.body.description ?? r.description, perms: req.body.perms ?? [...r.set] });
    if (mine) within(req, mine, { name: o.name, set: new Set(o.perms) }, 'change a role to');
    if ([...R.values()].some(x => x.id !== r.id && x.name.toLowerCase() === o.name.toLowerCase() && (x.builtin || x.dept_id === r.dept_id || x.dept_id === null || r.dept_id === null))) fail(409, 'There’s already a role with that name.');
    const before = [...r.set], gone = before.filter(p => !o.perms.includes(p)), added = o.perms.filter(p => !before.includes(p));
    const h = await holdersOf(r.id);
    const count = h.people.length + h.groups.length + h.docs.length;
    // changes apply to everyone who holds it, after a confirmation that lists them
    if ((gone.length || added.length) && count && !req.body.confirm) {
      return res.status(409).json({ error: `${count} hold${count === 1 ? 's' : ''} this role. The change applies to all of them.`, confirm: true,
        holders: [...h.people.map(p => `${p.name} (${p.code})`), ...h.groups.map(g => `group “${g.name}”`), ...h.docs.map(d => `a role on “${d.title}”`)] });
    }
    if (gone.includes('people')) {
      for (const deptId of [...new Set(h.people.map(p => p.dept_id))]) {
        const left = await peopleKeepers(deptId, x => x.role_id === r.id);
        if (!left.length) fail(409, 'Taking People and access out of this role would leave a department with nobody who has it. Give it to someone there first.');
      }
    }
    await db('roles').where({ id: r.id }).update({ name: o.name, description: o.description, perms: JSON.stringify(o.perms), updated_at: now() });
    rolesChanged();
    await audit(req, r.dept_id, 'role.edit', `role:${r.id}`, { name: o.name, was: r.name !== o.name ? r.name : undefined, added: added.length ? added : undefined, removed: gone.length ? gone : undefined });
    if (gone.length || added.length) {
      const ids = [...h.people.map(p => p.id)];
      if (h.groups.length) (await db('group_members').whereIn('group_id', h.groups.map(g => g.id))).forEach(m => ids.push(m.user_id));
      h.docs.forEach(d => { if (d.user_id) ids.push(d.user_id); });
      const lab = k => PERMS.find(p => p.key === k).label.toLowerCase();
      await N.notify([...new Set(ids)], { cat: 'access', kind: 'role.edited', actor: req.user.id, link: '#home', title: `${req.user.name} changed the role “${o.name}”, which you hold`,
        body: [added.length ? `It now also lets you: ${added.map(lab).join('; ')}.` : '', gone.length ? `It no longer lets you: ${gone.map(lab).join('; ')}.` : ''].filter(Boolean).join(' ') });
    }
    res.json({ ok: true });
  }));
  app.delete('/api/roles/:rid', wrap(async (req, res) => {
    need(req);
    const r = (await roleMap()).get(Number(req.params.rid));
    if (!r) fail(404, 'Role not found.');
    if (r.builtin) fail(400, 'Built-in roles can’t be deleted.');
    await mayEditRoles(req, r.dept_id);
    const h = await holdersOf(r.id);
    if (h.people.length + h.groups.length + h.docs.length) fail(409, 'Someone still holds this role. Take it away from them first.');
    await db('roles').where({ id: r.id }).del();
    rolesChanged();
    await audit(req, r.dept_id, 'role.delete', `role:${r.id}`, { name: r.name });
    res.json({ ok: true });
  }));
  // One person's roles in a department, as a set.
  app.put('/api/admin/depts/:did/members/:uid/roles', wrap(async (req, res) => {
    const deptId = Number(req.params.did), userId = Number(req.params.uid);
    await H.mustAdmin(req, deptId);
    if (!(await db('users').where({ id: userId }).first())) fail(404, 'Person not found.');
    const ids = (Array.isArray(req.body.role_ids) ? req.body.role_ids : []).map(Number).filter(Boolean);
    const changed = await setRoles(req, deptId, userId, ids, { multi: true });
    res.json({ ok: true, changed });
  }));
};
module.exports.KEYS = KEYS;
