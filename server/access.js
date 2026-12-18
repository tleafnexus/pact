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

const RANK = { viewer: 1, editor: 2, approver: 3, admin: 4 };
const DOC_RANK = { editor: 2, approver: 3 };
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

// Load a user's roles and grants once per request.
async function makeCtx(user, opts = {}) {
  const ctx = { user, roles: {}, via: {}, grants: {}, groups: [], docRoles: {}, shares: {}, experts: {}, delegations: [] };
  if (!user) return ctx;
  (await db('memberships').where({ user_id: user.id })).forEach(m => { ctx.roles[m.dept_id] = RANK[m.role] || 0; });
  ctx.groups = (await db('group_members').where({ user_id: user.id }).select('group_id')).map(r => r.group_id);
  if (ctx.groups.length) {
    (await db('group_roles').whereIn('group_id', ctx.groups)).forEach(g => {
      const r = Math.min(RANK[g.role] || 0, RANK.approver);
      if (r > (ctx.roles[g.dept_id] || 0)) { ctx.roles[g.dept_id] = r; ctx.via[g.dept_id] = g.group_id; }
    });
  }
  (await db('grants').where({ user_id: user.id, revoked: false }).andWhere('expires_on', '>=', today()))
    .forEach(g => { if (ctx.grants[g.dept_id] !== 'restricted') ctx.grants[g.dept_id] = g.scope; });
  const t = today();
  const rows = await db('doc_people').where(q => { q.where({ user_id: user.id }); if (ctx.groups.length) q.orWhereIn('group_id', ctx.groups); });
  for (const r of rows) {
    if (!live(r, t)) continue;
    const subs = J(r.subs, null);
    if (DOC_RANK[r.role]) ctx.docRoles[r.doc_id] = Math.max(ctx.docRoles[r.doc_id] || 0, DOC_RANK[r.role]);
    else if (r.role === 'reader') {
      const s = ctx.shares[r.doc_id] || { subs: new Set(), whole: false, restricted: false };
      if (subs) subs.forEach(x => s.subs.add(x)); else { s.whole = true; if (r.restricted) s.restricted = true; }
      ctx.shares[r.doc_id] = s;
    } else if (r.role === 'expert') {
      const s = ctx.experts[r.doc_id] || new Set();
      (subs || []).forEach(x => s.add(x));
      ctx.experts[r.doc_id] = s;
    }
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
const rankIn = (ctx, deptId) => (ctx.user && ctx.user.is_admin ? RANK.admin : ctx.roles[deptId] || 0);

// Everything a user may do with one document.
function docAccess(ctx, doc) {
  const deptRank = rankIn(ctx, doc.dept_id), docRank = ctx.docRoles[doc.id] || 0;
  const rank = Math.max(deptRank, docRank);
  const member = deptRank >= 1;
  const grant = deptRank ? null : ctx.grants[doc.dept_id] || null;
  const share = ctx.shares[doc.id] || null, expert = ctx.experts[doc.id] || null;
  const baseRead = member || doc.visibility === 'all' || (!!grant && doc.type === 'sop');
  const readPublished = !!doc.published_version && (baseRead || docRank > 0 || !!share || !!expert);
  // Subsections shown even if department only (explicitly shared or assigned to this person).
  const allowSubs = new Set([...(share ? share.subs : []), ...(expert || [])]);
  // Only the chosen subsections, when a share of some parts is the only way in.
  const onlySubs = !baseRead && !docRank && share && !share.whole && !expert ? new Set(share.subs) : null;
  const acc = {
    rank, member, grant, readPublished, docRank, share: !!share, expert: expert ? [...expert] : null, allowSubs, onlySubs,
    seeRestricted: member || grant === 'restricted' || docRank > 0 || !!(share && share.whole && share.restricted),
    readDraft: rank >= RANK.editor,
    edit: rank >= RANK.editor,
    approve: rank >= RANK.approver,
    ownApprove: rank >= RANK.approver,
    manage: deptRank >= RANK.admin,
    delegatedFor: [],
  };
  // Delegation (RM-21.9): the delegate gets the approver's approve and publish rights here.
  for (const d of ctx.delegations || []) {
    if (!covers(d, doc) || deptRank < 1) continue;
    const pa = docAccess(d.pctx, doc);
    if (!pa.approve) continue;
    acc.delegatedFor.push({ id: d.principal.id, name: d.principal.name, delegation: d.id });
    acc.approve = acc.readDraft = acc.edit = true;
    acc.seeRestricted = acc.seeRestricted || pa.seeRestricted;
    acc.rank = Math.max(acc.rank, RANK.approver);
  }
  acc.readPublished = acc.readPublished || (!!doc.published_version && acc.approve);
  acc.any = acc.readPublished || acc.rank >= RANK.editor;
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

module.exports = { RANK, DOC_RANK, makeCtx, rankIn, docAccess, actingFor, chainState, chainActor, filterRestricted, visibleTo, filterMemos, today, live, running, covers, J };
