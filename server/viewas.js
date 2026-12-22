'use strict';
// RM-28 View as: an admin sees PACT exactly as one person sees it, to help them ("I can't see 3.16").
//  - Site admins can view as anyone. People with People and access can view as people in their own
//    departments only, and then the person's access is cut to those departments: anything they see only
//    because of another department is left out ("Outside your departments"). Nobody but a site admin
//    can view as a site admin.
//  - Strictly read-only: while it runs, the server refuses every change (only Exit and Sign out work),
//    it doesn't count as the person's visit, doesn't mark their notices read and sends no notices.
//  - It's tied to the admin's session, ends after 30 minutes or on Exit, and every one is in the
//    activity log and in the person's own Account → My access.
const { db } = require('./db');
const auth = require('./auth');
const { makeCtx, deptsWith, isMember } = require('./access');

const cfg = require('./cfg');
const minutes = () => cfg.get('viewas_minutes'); // RM-43: a setting (default 30)
const now = () => new Date().toISOString();
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const log = (adminId, action, target, detail) => db('audit').insert({ at: now(), user_id: adminId, dept_id: null, action, target, detail: detail ? JSON.stringify(detail) : null });

async function end(row, why) {
  const at = why === 'timed out' ? row.expires_at : now();
  await db('view_as').where({ id: row.id }).whereNull('ended_at').update({ ended_at: at, ended_how: why });
  const u = await db('users').where({ id: row.user_id }).first();
  await log(row.admin_id, 'viewas.end', `user:${row.user_id}`, { as: u ? u.name : null, how: why });
}

// Runs after the session is loaded: swaps in the person being viewed as, and refuses changes.
async function layer(req, res, next) {
  try {
    if (!req.user) return next();
    const token = auth.sessionToken(req);
    const row = token && await db('view_as').where({ session_token: token }).whereNull('ended_at').orderBy('id', 'desc').first();
    if (!row) return next();
    const target = await db('users').where({ id: row.user_id, active: true }).first();
    if (Date.now() > Date.parse(row.expires_at) || !target || row.admin_id !== req.user.id) {
      await end(row, !target ? 'account turned off' : 'timed out');
      return next();
    }
    const scope = J(row.scope, null);
    req.realUser = req.user;
    // __scope limits what makeCtx gives them to the admin's own departments.
    req.user = { ...target, __scope: scope ? new Set(scope) : null };
    req.viewAs = { id: row.id, user_id: target.id, name: target.name, reason: row.reason, started_at: row.started_at, expires_at: row.expires_at, by: req.realUser.name, scoped: !!scope };
    const p = req.path;
    if (req.method !== 'GET' && req.method !== 'HEAD' && p !== '/view-as/exit' && p !== '/logout') {
      return res.status(403).json({ error: `Read-only: you’re viewing PACT as ${target.name}, so nothing can be changed. Exit “view as” to make changes.` });
    }
    next();
  } catch (e) { next(e); }
}

function mount(app, H) {
  const { wrap, need, fail, str } = H;

  // Who this admin may view as, and the departments it's limited to (null = everywhere, for site admins).
  async function allowed(admin, target) {
    if (!target || !target.active) fail(404, 'That person’s account is off or gone.');
    if (target.id === admin.id) fail(400, 'You can’t view as yourself.');
    if (admin.is_admin) return null;
    if (target.is_admin) fail(403, 'Only a site admin can view as a site admin.');
    const mine = await deptsWith(await makeCtx(admin, { noDelegation: true }), 'people');
    if (!mine.length) fail(403, 'Only site admins and people with People and access can view as someone.');
    const tctx = await makeCtx(target, { noDelegation: true });
    if (!mine.some(d => isMember(tctx, d))) fail(403, `${target.name} isn’t in a department you manage people for.`);
    return mine;
  }

  app.post('/api/view-as', wrap(async (req, res) => {
    const admin = need(req);
    if (req.viewAs) fail(400, 'Exit the current “view as” first.');
    const target = await db('users').where({ id: Number(req.body.user_id) || 0 }).first();
    const scope = await allowed(admin, target);
    const reason = str(req.body.reason, 200);
    if (reason.length < 3) fail(400, 'Say why, for the record (for example “Can’t see 3.16”).');
    const token = auth.sessionToken(req);
    const open = await db('view_as').where({ session_token: token }).whereNull('ended_at');
    for (const r of open) await end(r, 'replaced');
    const t = Date.now();
    const [id] = await db('view_as').insert({ session_token: token, admin_id: admin.id, user_id: target.id, reason, scope: scope ? JSON.stringify(scope) : null,
      started_at: new Date(t).toISOString(), expires_at: new Date(t + minutes() * 60e3).toISOString() });
    await log(admin.id, 'viewas.start', `user:${target.id}`, { as: target.name, reason, minutes: minutes(), limited_to: scope || undefined });
    res.json({ ok: true, id, minutes: minutes() });
  }));

  app.post('/api/view-as/exit', wrap(async (req, res) => {
    need(req);
    if (req.viewAs) await end({ id: req.viewAs.id, admin_id: req.realUser.id, user_id: req.viewAs.user_id }, 'exit');
    res.json({ ok: true });
  }));

  // For Account → My access: every time someone viewed PACT as this person.
  H.viewedAs = async userId => (await db('view_as').join('users', 'users.id', 'view_as.admin_id').where('view_as.user_id', userId)
    .orderBy('view_as.id', 'desc').limit(50).select('view_as.started_at', 'view_as.ended_at', 'view_as.reason', 'users.name as by'))
    .map(r => ({ at: r.started_at, ended_at: r.ended_at, reason: r.reason, by: r.by }));
}

module.exports = { layer, mount, end, minutes };
