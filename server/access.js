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
//
//  RM-21 people and access. These only ever add to what the department role gives:
//  - PACT groups can hold a department role (viewer, editor or approver) for all their members.
//  - Document roles (doc_people, role editor | approver) make a person or group an editor or
//    approver of one document. Being made one is an explicit act by an approver, so they also see
//    that document's department-only parts (an editor can't safely edit around placeholders).
//  - Shares (role reader) give read-only access to the published text, of the whole document or
//    chosen subsections, until an optional end date. A whole-document share shows department-only
//    parts only if the approver ticked that; chosen subsections are shown because they were chosen.
//  - Subject-matter experts (role expert) can read the published text, including their own parts.
//  - Delegation: while it runs, a delegate holds their approver's approve-and-publish rights for its
//    scope, in departments where the delegate is a member. Delegated rights are never passed on.
const { db } = require('./db');

const { ALL } = require('./perms');
const { practiceMap } = require('./practice');
// Today's date in the server's time zone (TZ, e.g. America/Denver in docker-compose.yml), so
// effective dates change over at local midnight and match the date people see in their browser.
const today = () => { const t = new Date(), p = n => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; };
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };

// A document assignment (doc_people row) is in force: not lapsed.
const live = (r, t = today()) => !r.ends_on || r.ends_on >= t;
// A delegation is running today.
const running = (d, t = today()) => !d.ended_at && d.starts_on <= t && d.ends_on >= t;
// Does delegation d cover this document?
const covers = (d, doc) => d.scope === 'all' || (d.scope === 'dept' && d.dept_id === doc.dept_id) || (d.scope === 'docs' && J(d.doc_ids, []).map(Number).includes(doc.id));

/* ----- roles (RM-23) -----
   Roles are rows of permissions. They change rarely, so they're cached and reloaded after any change. */
let ROLES = null;
async function roleMap() {
  if (!ROLES) {
    const rows = await db('roles').select();
    ROLES = new Map(rows.map(r => [r.id, { ...r, builtin: !!r.builtin, set: new Set(J(r.perms, [])) }]));
  }
  return ROLES;
}
const rolesChanged = () => { ROLES = null; };
const presetId = async key => { for (const r of (await roleMap()).values()) if (r.key === key) return r.id; return null; };
const EMPTY = new Set();
const addAll = (to, from) => { from.forEach(x => to.add(x)); return to; };

// Load a person's permissions and grants once per request.
//  perms[deptId]: what their department roles (their own and their groups') give them there.
//  docPerms[docId]: what their document roles give them on that document.
async function makeCtx(user, opts = {}) {
  const ctx = { user, perms: {}, roleIds: {}, via: {}, grants: {}, groups: [], docPerms: {}, docRoleIds: {}, shares: {}, experts: {}, delegations: [] };
  if (!user) return ctx;
  const R = await roleMap();
  const give = (deptId, roleId, groupId) => {
    const r = R.get(roleId); if (!r) return;
    addAll(ctx.perms[deptId] = ctx.perms[deptId] || new Set(), r.set);
    (ctx.roleIds[deptId] = ctx.roleIds[deptId] || []).push(roleId);
    if (groupId) (ctx.via[deptId] = ctx.via[deptId] || []).push({ role_id: roleId, group_id: groupId });
  };
  (await db('member_roles').where({ user_id: user.id })).forEach(m => give(m.dept_id, m.role_id, null));
  ctx.groups = (await db('group_members').where({ user_id: user.id }).select('group_id')).map(r => r.group_id);
  if (ctx.groups.length) (await db('group_roles').whereIn('group_id', ctx.groups)).forEach(g => give(g.dept_id, g.role_id, g.group_id));
  // RM-48.4: a practice department can mirror a real one: the roles held there count here too
  ctx.practice = await practiceMap();
  for (const p of ctx.practice.values()) if (p.practice_of && ctx.roleIds[p.practice_of]) [...ctx.roleIds[p.practice_of]].forEach(r => give(p.id, r, null));
  (await db('grants').where({ user_id: user.id, revoked: false }).andWhere('expires_on', '>=', today()))
    .forEach(g => { if (ctx.grants[g.dept_id] !== 'restricted') ctx.grants[g.dept_id] = g.scope; });
  const t = today();
  const rows = await db('doc_people').where(q => { q.where({ user_id: user.id }); if (ctx.groups.length) q.orWhereIn('group_id', ctx.groups); });
  for (const r of rows) {
    if (!live(r, t)) continue;
    const subs = J(r.subs, null);
    if (r.role === 'role' && R.get(r.role_id)) {
      addAll(ctx.docPerms[r.doc_id] = ctx.docPerms[r.doc_id] || new Set(), R.get(r.role_id).set);
      (ctx.docRoleIds[r.doc_id] = ctx.docRoleIds[r.doc_id] || []).push(r.role_id);
    } else if (r.role === 'reader') {
      const s = ctx.shares[r.doc_id] || { subs: new Set(), whole: false, restricted: false };
      if (subs) subs.forEach(x => s.subs.add(x)); else { s.whole = true; if (r.restricted) s.restricted = true; }
      ctx.shares[r.doc_id] = s;
    } else if (r.role === 'expert') {
      const s = ctx.experts[r.doc_id] || new Set();
      (subs || []).forEach(x => s.add(x));
      ctx.experts[r.doc_id] = s;
    }
  }
  // RM-28: viewing as someone from a department admin's seat shows only what they hold in the admin's
  // departments; what comes only from another department is left out.
  const scope = user.__scope;
  if (scope) {
    for (const k of ['perms', 'roleIds', 'via', 'grants']) for (const d of Object.keys(ctx[k])) if (!scope.has(Number(d))) delete ctx[k][d];
    const ids = [...new Set([...Object.keys(ctx.docPerms), ...Object.keys(ctx.shares), ...Object.keys(ctx.experts)].map(Number))];
    const out = ids.length ? (await db('docs').whereIn('id', ids).select('id', 'dept_id')).filter(d => !scope.has(d.dept_id)).map(d => d.id) : [];
    for (const id of out) { delete ctx.docPerms[id]; delete ctx.docRoleIds[id]; delete ctx.shares[id]; delete ctx.experts[id]; }
  }
  if (!opts.noDelegation) {
    const ds = (await db('delegations').where({ delegate_id: user.id }).whereNull('ended_at')).filter(d => running(d, t));
    for (const d of ds) {
      const p = await db('users').where({ id: d.approver_id, active: true }).first();
      if (p) ctx.delegations.push({ ...d, principal: { id: p.id, name: p.name }, pctx: await makeCtx(p, { noDelegation: true }) });
    }
  }
  return ctx;
}
// A person's permissions in a department; site admins hold every department permission.
const deptPerms = (ctx, deptId) => (ctx.user && ctx.user.is_admin ? ALL : ctx.perms[deptId] || EMPTY);
const can = (ctx, deptId, perm) => deptPerms(ctx, deptId).has(perm);
// In the department: holds at least one role there (their own or through a group).
const isMember = (ctx, deptId) => !!(ctx.user && (ctx.user.is_admin || (ctx.perms[deptId] && ctx.roleIds[deptId] && ctx.roleIds[deptId].length)));
// Departments where they hold a permission (all of them for a site admin).
const deptsWith = async (ctx, perm) => (ctx.user && ctx.user.is_admin ? (await db('departments').select('id')).map(d => d.id) : Object.keys(ctx.perms).map(Number).filter(id => ctx.perms[id].has(perm)));

// Everything a user may do with one document.
function docAccess(ctx, doc) {
  const D = deptPerms(ctx, doc.dept_id), X = ctx.docPerms[doc.id] || EMPTY;
  const has = p => D.has(p) || X.has(p);
  const member = isMember(ctx, doc.dept_id), docRole = X.size > 0;
  const grant = member ? null : ctx.grants[doc.dept_id] || null;
  const share = ctx.shares[doc.id] || null, expert = ctx.experts[doc.id] || null;
  const baseRead = (member && has('read')) || doc.visibility === 'all' || (!!grant && doc.type === 'sop');
  const readPublished = !!doc.published_version && (baseRead || docRole || !!share || !!expert);
  // Subsections shown even if department only (explicitly shared or assigned to this person).
  const allowSubs = new Set([...(share ? share.subs : []), ...(expert || [])]);
  // Only the chosen subsections, when a share of some parts is the only way in.
  const onlySubs = !baseRead && !docRole && share && !share.whole && !expert ? new Set(share.subs) : null;
  const acc = {
    member, grant, readPublished, docRole, share: !!share, expert: expert ? [...expert] : null, allowSubs, onlySubs,
    // being given a role on a document is an explicit act, so it shows its department-only parts too
    seeRestricted: has('read_restricted') || grant === 'restricted' || docRole || !!(share && share.whole && share.restricted),
    edit: has('edit'), approve: has('approve'), ownApprove: has('approve'), reviews: has('reviews'), suggestions: has('suggestions'),
    memoWrite: has('memo_write'), memoDecide: has('memo_decide'), settings: has('settings'), header: has('header'), delete: has('delete'),
    // the document's People panel: People and access, or its own approvers (not delegates)
    people: has('people') || has('approve'),
    perms: new Set([...D, ...X]),
    delegatedFor: [],
  };
  acc.readDraft = acc.edit || acc.approve || acc.reviews;
  // Delegation (RM-21.9): the delegate gets the approver's Approve and publish here, and reads what they approve.
  for (const d of ctx.delegations || []) {
    if (!covers(d, doc) || !member) continue;
    const pa = docAccess(d.pctx, doc);
    if (!pa.approve) continue;
    acc.delegatedFor.push({ id: d.principal.id, name: d.principal.name, delegation: d.id });
    acc.approve = acc.readDraft = true;
    acc.seeRestricted = acc.seeRestricted || pa.seeRestricted;
  }
  acc.readPublished = acc.readPublished || (!!doc.published_version && acc.approve);
  // RM-36: Suggest a change is for people tied to the document: members of its department (any role,
  // directly or through a group) and people who hold a part on it (a document role, a place in its
  // approval chain, a subject-matter expert place). Read-access holders, other readers and, for
  // documents published to everyone, any account can read but not suggest. People it's shared with
  // read-only can, when its approvers turn that on (RM-36.1). Reviews are separate and unchanged.
  const chain = typeof doc.chain === 'string' ? J(doc.chain, null) : doc.chain;
  const inChain = !!(ctx.user && chain && Array.isArray(chain.steps) && chain.steps.includes(ctx.user.id));
  acc.suggest = !!doc.published_version && acc.readPublished && (member || docRole || !!expert || inChain || acc.approve || (!!share && !!doc.suggest_shared));
  acc.any = acc.readPublished || acc.readDraft;
  // RM-32.4: approvers archive a document that's no longer in effect (for agreements, those who bring them in)
  acc.archive = doc.type === 'agreement' ? can(ctx, doc.dept_id, 'correct') : acc.approve;
  // RM-39: an agreement (CBA) is read-only for everyone: no drafts, change drafts, suggestions, reviews,
  // approval chains or memos. People with Correct reference documents bring it in, proofread it and fix
  // transcription errors; everyone with an account reads it.
  if (doc.type === 'agreement') {
    Object.assign(acc, { edit: false, readDraft: false, approve: false, ownApprove: false, reviews: false, suggestions: false, suggest: false, memoWrite: false, memoDecide: false, header: false,
      readPublished: !!doc.published_version, seeRestricted: true });
    acc.correct = can(ctx, doc.dept_id, 'correct');
    acc.delete = acc.delete || acc.correct; // those who bring agreements in can also remove one brought in by mistake
  }
  // RM-48: a practice document is only for people with a role in its practice department (their own,
  // a group's, a mirrored one, or a role on the document): not site admins as such, not readers of
  // documents published to everyone, not access grants. It never shows in anyone else's lists.
  acc.practice = !!(ctx.practice && ctx.practice.has(doc.dept_id));
  if (acc.practice && !((ctx.roleIds[doc.dept_id] || []).length) && !docRole) {
    for (const k of Object.keys(acc)) if (typeof acc[k] === 'boolean') acc[k] = false;
    Object.assign(acc, { grant: null, expert: null, onlySubs: null, allowSubs: new Set(), perms: new Set(), delegatedFor: [], practice: true });
  }
  // An archived document is read-only: no drafts, change drafts, suggestions, reviews, approvals or memos.
  if (doc.archived_at) {
    Object.assign(acc, { edit: false, readDraft: false, approve: false, ownApprove: false, reviews: false, suggestions: false, suggest: false, memoWrite: false, memoDecide: false, header: false, correct: false });
    acc.archived = true;
  }
  return acc;
}

// Who an approval or publish is recorded as. Approving as yourself if you hold the right;
// otherwise for the approver who delegated to you. `want` picks a principal when there's a choice.
function actingFor(acc, want) {
  if (want && Number(want) !== 0) {
    const d = acc.delegatedFor.find(x => x.id === Number(want));
    if (!d) return { error: 'You aren’t delegated to approve for that person on this document.' };
    return { for: d };
  }
  if (acc.ownApprove) return { for: null };
  if (acc.delegatedFor.length) return { for: acc.delegatedFor[0] };
  return { error: 'Only approvers can do that.' };
}

/* ----- approval chains (RM-21.3) -----
   chain: { mode: 'order' | 'any', steps: [userId, ...] }. approvals: [{ step, user_id, name, for_id,
   for_name, at, sig }]. An approval counts only while the text is the same as when it was given (sig). */
function chainState(chain, approvals, sig) {
  if (!chain || !chain.steps || !chain.steps.length) return null;
  const valid = (approvals || []).filter(a => a.sig === sig);
  const steps = chain.steps.map((uid, i) => ({ step: i, user_id: uid, approval: valid.find(a => a.step === i) || null }));
  const next = chain.mode === 'order' ? steps.find(s => !s.approval) || null : null;
  return { mode: chain.mode, steps, done: steps.every(s => s.approval), next: next ? next.step : null };
}
// Which step can this person approve now, and in whose name? Rules: your own step first; otherwise
// a step whose approver delegated to you, unless you already hold another place in this chain (one
// person can't fill two places). In order, only the next step can approve.
function chainActor(ctx, acc, state, want) {
  const me = ctx.user.id, w = want ? Number(want) : 0;
  const canFill = s => {
    if (s.user_id === me) return !w || w === me ? { step: s.step, for: null } : null;
    const d = acc.delegatedFor.find(x => x.id === s.user_id && (!w || x.id === w));
    return d ? { step: s.step, for: d } : null;
  };
  const could = state.steps.filter(s => !s.approval).map(canFill).filter(Boolean);
  if (!could.length) return { error: state.steps.some(s => s.user_id === me && s.approval) ? 'You’ve already approved this.' : 'You aren’t one of the approvers in this document’s approval chain.' };
  const now = state.mode === 'order' ? could.filter(x => x.step === state.next) : could;
  if (!now.length) return { error: 'It isn’t your turn yet: the approvals go in order.' };
  const own = now.find(x => !x.for);
  if (own) return own;
  if (state.steps.some(s => s.user_id === me)) return { error: 'You already hold a place in this approval chain, so you can’t also approve in place of someone else in it. Ask another approver to cover for them.' };
  return now[0];
}

// Replace department-only parts with placeholders that keep numbering intact.
// Returns { content, hidden:Set(ids of everything the reader may not see) }.
// allow: ids of subsections to show anyway (department-only parts assigned to a reviewer).
// only: when set, every subsection not in it becomes a placeholder too (a share of chosen parts).
function filterRestricted(content, allow = new Set(), only = null) {
  const hidden = new Set();
  const hideAll = node => {
    hidden.add(node.id);
    (node.blocks || []).forEach(hideAll);
    (node.items || []).forEach(hideAll);
  };
  const ph = u => { if (allow.has(u.id) && (!only || only.has(u.id))) return u; hideAll(u); return { id: u.id, title: '', by: '', date: '', blocks: [], restricted: true, placeholder: true }; };
  const secs = (content.secs || []).map(s => {
    const out = (s.restricted || only) && !s.subs.some(u => allow.has(u.id) && (!only || only.has(u.id)));
    if (out) { hidden.add(s.id); return { id: s.id, title: '', pre: !!s.pre, restricted: true, placeholder: true, subs: s.subs.map(ph) }; }
    if (s.restricted) return { ...s, subs: s.subs.map(ph) };
    return { ...s, subs: s.subs.map(u => (u.restricted || (only && !only.has(u.id)) ? ph(u) : u)) };
  });
  return { content: { ...content, secs }, hidden };
}

// What one reader may see of some content: department-only parts as placeholders unless they may
// see them, and with a share of chosen parts, only those parts. extra: more subsections to show
// (the ones in their review assignment). Returns { content, hidden, filtered }.
function visibleTo(acc, content, extra = []) {
  if (acc.seeRestricted && !acc.onlySubs) return { content, hidden: new Set(), filtered: false };
  const allow = acc.seeRestricted ? new Set((content.secs || []).flatMap(s => s.subs.map(u => u.id))) : new Set([...acc.allowSubs, ...extra]);
  const f = filterRestricted(content, allow, acc.onlySubs);
  return { ...f, filtered: true };
}

// Hide memos that point only at parts the reader can't see, and drop hidden targets.
function filterMemos(memos, hidden) {
  return memos
    .map(m => ({ before: (m.targets || []).length, m: { ...m, targets: (m.targets || []).filter(t => !hidden.has(t)) } }))
    .filter(x => !x.before || x.m.targets.length)
    .map(x => x.m);
}

module.exports = { makeCtx, roleMap, rolesChanged, presetId, deptPerms, can, isMember, deptsWith, docAccess, actingFor, chainState, chainActor, filterRestricted, visibleTo, filterMemos, today, live, running, covers, J };
