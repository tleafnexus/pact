'use strict';
// Who can see and do what. Every permission decision in PACT goes through this file.
//
//  Roles are per department:  viewer < editor < approver < admin. Site admins act as admin everywhere.
//  Published SOPs (visibility "all") are readable by every signed-in user.
//  Other documents (visibility "department") are readable by department members only.
//  Parts marked "department only" are replaced with placeholders for anyone outside the
//  department, unless they hold an access grant with scope "restricted".
//  Access grants (e.g. union stewards) give read access to a department's published SOPs.
//  Drafts are visible to editors and above, and to anyone with an open review assignment on
//  that document (read only; set in ctxDoc).
const { db } = require('./db');

const RANK = { viewer: 1, editor: 2, approver: 3, admin: 4 };
// Today's date in the server's time zone (TZ, e.g. America/Denver in docker-compose.yml), so
// effective dates change over at local midnight and match the date people see in their browser.
const today = () => { const t = new Date(), p = n => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; };

// Load a user's roles and grants once per request.
async function makeCtx(user) {
  const ctx = { user, roles: {}, grants: {} };
  if (!user) return ctx;
  (await db('memberships').where({ user_id: user.id })).forEach(m => { ctx.roles[m.dept_id] = RANK[m.role] || 0; });
  (await db('grants').where({ user_id: user.id, revoked: false }).andWhere('expires_on', '>=', today()))
    .forEach(g => { if (ctx.grants[g.dept_id] !== 'restricted') ctx.grants[g.dept_id] = g.scope; });
  return ctx;
}
const rankIn = (ctx, deptId) => (ctx.user && ctx.user.is_admin ? RANK.admin : ctx.roles[deptId] || 0);

// Everything a user may do with one document.
function docAccess(ctx, doc) {
  const rank = rankIn(ctx, doc.dept_id);
  const grant = rank ? null : ctx.grants[doc.dept_id] || null;
  const member = rank >= 1;
  const readPublished = !!doc.published_version && (member || doc.visibility === 'all' || (!!grant && doc.type === 'sop'));
  return {
    rank, member, grant, readPublished,
    seeRestricted: member || grant === 'restricted',
    readDraft: rank >= RANK.editor,
    edit: rank >= RANK.editor,
    approve: rank >= RANK.approver,
    manage: rank >= RANK.admin,
    any: readPublished || rank >= RANK.editor,
  };
}

// Replace department-only parts with placeholders that keep numbering intact.
// Returns { content, hidden:Set(ids of everything the reader may not see) }.
// allow: ids of subsections to show anyway (department-only parts assigned to a reviewer).
function filterRestricted(content, allow = new Set()) {
  const hidden = new Set();
  const hideAll = node => {
    hidden.add(node.id);
    (node.blocks || []).forEach(hideAll);
    (node.items || []).forEach(hideAll);
  };
  const ph = u => { if (allow.has(u.id)) return u; hideAll(u); return { id: u.id, title: '', by: '', date: '', blocks: [], restricted: true, placeholder: true }; };
  const secs = (content.secs || []).map(s => {
    if (s.restricted && s.subs.some(u => allow.has(u.id))) return { ...s, subs: s.subs.map(ph) };
    if (s.restricted) { hidden.add(s.id); return { id: s.id, title: '', pre: !!s.pre, restricted: true, placeholder: true, subs: s.subs.map(ph) }; }
    return { ...s, subs: s.subs.map(u => (u.restricted ? ph(u) : u)) };
  });
  return { content: { ...content, secs }, hidden };
}

// Hide memos that point only at parts the reader can't see, and drop hidden targets.
function filterMemos(memos, hidden) {
  return memos
    .map(m => ({ before: (m.targets || []).length, m: { ...m, targets: (m.targets || []).filter(t => !hidden.has(t)) } }))
    .filter(x => !x.before || x.m.targets.length)
    .map(x => x.m);
}

module.exports = { RANK, makeCtx, rankIn, docAccess, filterRestricted, filterMemos, today };
