'use strict';
// RM-25 dashboard: the home page's cards, built from what this person may do (RM-23) and what's
// waiting. Each card appears only when the person can see it and it has something in it. Also
// pins, and searching every document the person can read.
const { db } = require('./db');
const { makeCtx, docAccess, visibleTo, filterMemos, today, J } = require('./access');
const changes = require('./changes');

const VISIT_GAP = 30 * 60e3; // a new visit starts after half an hour away
const SHOW = 50; // items per card; the page shows the first few and "Show all"

module.exports = function mount(app, H) {
  const { wrap, need, fail, str, now, names } = H;
  const addDays = (d, n) => H.addDays(d, n);

  // Published text, once per version (it never changes).
  const TEXT = new Map();
  async function published(doc, v = doc.published_version) {
    const k = `${doc.id}:${v}`;
    if (!TEXT.has(k)) {
      const r = await db('doc_versions').where({ doc_id: doc.id, version: v }).first();
      if (TEXT.size > 400) TEXT.clear();
      TEXT.set(k, r ? JSON.parse(r.content) : null);
    }
    return TEXT.get(k);
  }
  // Every document still in use, with what this person may do with it.
  // Archived documents (RM-32.4) are left out unless asked for (search's "Include archived").
  async function myDocs(u, withArchived) {
    const ctx = await makeCtx(u);
    const rows = await db('docs').join('departments', 'departments.id', 'docs.dept_id').whereNull('docs.deleted_at').where(w => { if (!withArchived) w.whereNull('docs.archived_at'); }).select('docs.*', 'departments.code as dept_code');
    const vr = rows.length ? await db('doc_versions').whereIn('doc_id', rows.map(r => r.id)).select('doc_id', 'version', 'effective_on') : [];
    const out = [];
    for (const d of rows) { H.versionState(d, vr); const acc = docAccess(ctx, d); if (acc.any) out.push({ doc: d, acc }); }
    return { ctx, docs: out };
  }
  const card = (key, title, items, extra) => ({ key, title, count: items.length, items: items.slice(0, SHOW), ...(extra || {}) });

  // "Since your last visit": a visit is a stretch of use with no gap of half an hour or more.
  async function visit(u, peek) {
    const row = await db('users').where({ id: u.id }).first();
    const t = Date.now(), last = row.visit_at ? new Date(row.visit_at).getTime() : 0;
    let prev = row.visit_prev;
    if (!peek) {
      // a new visit starts from the last one; the very first starts two weeks back, and stays put
      if (!last) prev = new Date(t - 14 * 864e5).toISOString();
      else if (t - last > VISIT_GAP) prev = row.visit_at;
      await db('users').where({ id: u.id }).update({ visit_at: new Date(t).toISOString(), visit_prev: prev });
    }
    return prev || new Date(t - 14 * 864e5).toISOString();
  }

  app.get('/api/dashboard', wrap(async (req, res) => {
    const u = need(req);
    const since = await visit(u, !!req.query.peek || !!req.viewAs); // RM-28: viewing as someone isn't their visit
    const { ctx, docs } = await myDocs(u);
    const T = today(), soon = addDays(T, 30), cards = [];
    const byId = new Map(docs.map(x => [x.doc.id, x]));
    const ids = docs.map(x => x.doc.id);
    const label = async (doc, block) => { const c = await published(doc); return c ? ((changes.labels(c).get(block) || {}).label || '') : ''; };

    /* ----- for approvers ----- */
    // Waiting for your sign-off: drafts and change drafts sent for approval where they can approve; with an
    // approval chain, only when it's their turn. Delegated ones are marked.
    const signoff = [];
    const cds = ids.length ? await db('change_drafts').whereIn('doc_id', ids).whereIn('state', ['editing', 'submitted']) : [];
    for (const { doc, acc } of docs) {
      if (!acc.approve) continue;
      const targets = [];
      if (doc.draft_state === 'submitted') targets.push(null);
      cds.filter(c => c.doc_id === doc.id && c.state === 'submitted').forEach(c => targets.push(c.id));
      for (const cid of targets) {
        const t = await H.target(doc, cid, { open: false });
        const ch = await H.chainView(doc, t, ctx, acc);
        if (ch && !ch.can_approve) continue;
        const forName = ch ? ch.acting_for : !acc.ownApprove && acc.delegatedFor.length ? acc.delegatedFor[0].name : null;
        const nm = await names([t.submitted_by]);
        signoff.push({ title: t.kind === 'change' ? `${doc.title}: ${t.title}` : doc.title, sub: `Sent by ${nm[t.submitted_by] || 'someone'}${t.submitted_at ? ' on ' + t.submitted_at.slice(0, 10) : ''}${ch ? ` · approval ${ch.steps.filter(x => x.approval).length + 1} of ${ch.steps.length}` : ''}`,
          tag: forName ? `For ${forName}` : null, link: `#doc-${doc.id}${cid ? '-c' + cid : ''}`, dept: doc.dept_code, at: t.submitted_at });
      }
    }
    // Review reports that came back, for those who handle reviews.
    const reports = [];
    const asg = ids.length ? await db('assignments').whereIn('doc_id', ids).where({ status: 'submitted' }) : [];
    const rgroups = new Map();
    for (const a of asg) { const x = byId.get(a.doc_id); if (!x || !x.acc.reviews) continue; const k = `${a.doc_id}:${a.change_id || ''}`; rgroups.set(k, [...(rgroups.get(k) || []), a]); }
    for (const [k, list] of rgroups) {
      const [did, cid] = k.split(':'); const { doc } = byId.get(Number(did));
      const nm = await names(list.map(a => a.reviewer_id));
      reports.push({ title: doc.title, sub: `${list.length} report${list.length > 1 ? 's' : ''} in: ${list.map(a => nm[a.reviewer_id]).join(', ')}${list.some(a => a.expert_id) ? ' (subject-matter expert)' : ''}`, link: `#doc-${doc.id}${cid ? '-c' + cid : ''}-reviews`, dept: doc.dept_code });
    }
    // Memos needing a decision: the yearly review, or expired and waiting to be confirmed.
    const memoDecide = [], memosLive = [];
    for (const { doc, acc } of docs) {
      const ms = await H.memosOf(doc.id);
      if (!ms.length) continue;
      let visible = ms, c = null;
      if (doc.published_version) c = await published(doc);
      if (doc.published_version && !acc.member) visible = filterMemos(ms, visibleTo(acc, c).hidden);
      if (!c && acc.member) c = J(doc.draft, null);
      // RM-41: link a memo to the parts it overrides, in document order (only parts this person can see)
      const L = c ? changes.labels(c) : new Map(), order = [...L.keys()];
      const partsOf = m => (m.targets || []).filter(t => L.has(t)).sort((a, b) => order.indexOf(a) - order.indexOf(b))
        .map(t => ({ label: L.get(t).label, link: `#doc-${doc.id}-at-${t}?m=${encodeURIComponent(m.id)}` }));
      const memoLink = `#doc-${doc.id}-memo-`;
      for (const m of visible) {
        if (m.state) continue;
        const parts = partsOf(m), link = memoLink + encodeURIComponent(m.id);
        const expired = m.expires && m.expires < T, due = m.review && m.review <= T;
        if (acc.memoDecide && (expired || due)) memoDecide.push({ title: `${m.no}${m.title ? ': ' + m.title : ''}`, sub: `${doc.title} · ${expired ? `expired ${m.expires}: confirm it so it can be cleared` : `yearly review due ${m.review}: adopt, extend or rescind`}`, link, parts, dept: doc.dept_code, warn: true });
        if (!expired && (!m.date || m.date <= T) && (acc.readPublished || acc.member)) memosLive.push({ title: `${m.no}${m.title ? ': ' + m.title : ''}`, sub: `${doc.title}${m.expires ? ` · until ${m.expires}` : ''}`, link, parts, dept: doc.dept_code });
      }
    }
    // Documents due or overdue for a full review.
    const due = [];
    for (const { doc, acc } of docs) {
      if (!acc.ownApprove || !doc.published_version || !doc.review_months) continue;
      const d = await H.docDates(doc, doc.published_version);
      if (d && d.next_due && d.next_due <= soon) due.push({ title: doc.title, sub: d.next_due < T ? `Overdue: was due ${d.next_due}` : `Due ${d.next_due}`, warn: d.next_due < T, link: `#doc-${doc.id}`, dept: doc.dept_code, at: d.next_due });
    }
    due.sort((a, b) => a.at.localeCompare(b.at));

    /* ----- for editors ----- */
    const drafts = [], sentBack = [], sugg = [];
    for (const { doc, acc } of docs) {
      if (!acc.edit) continue;
      if (doc.draft_state === 'editing' && /^Sent back/.test(doc.state_note || '') && doc.submitted_by === u.id) sentBack.push({ title: doc.title, sub: doc.state_note, link: `#doc-${doc.id}`, dept: doc.dept_code });
      else if (doc.draft_state === 'editing' && doc.updated_by === u.id) {
        const lastPub = doc.latest_version ? (await db('doc_versions').where({ doc_id: doc.id, version: doc.latest_version }).first()).published_at : '';
        if (!lastPub || doc.updated_at > lastPub) drafts.push({ title: doc.title, sub: `Full draft · you last saved ${String(doc.updated_at).slice(0, 10)}`, link: `#doc-${doc.id}`, dept: doc.dept_code, at: doc.updated_at });
      }
      for (const c of cds.filter(c => c.doc_id === doc.id && c.state === 'editing')) {
        if (/^Sent back/.test(c.state_note || '') && c.submitted_by === u.id) sentBack.push({ title: `${doc.title}: ${c.title}`, sub: c.state_note, link: `#doc-${doc.id}-c${c.id}`, dept: doc.dept_code });
        else if (c.created_by === u.id) drafts.push({ title: `${doc.title}: ${c.title}`, sub: `Change draft · ${JSON.parse(c.subs).length} subsection${JSON.parse(c.subs).length > 1 ? 's' : ''}`, link: `#doc-${doc.id}-c${c.id}`, dept: doc.dept_code, at: c.updated_at || c.created_at });
      }
    }
    drafts.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const openSg = ids.length ? await db('suggestions').whereIn('doc_id', ids).where({ status: 'open' }).select('doc_id') : [];
    const sc = new Map(); openSg.forEach(r => sc.set(r.doc_id, (sc.get(r.doc_id) || 0) + 1));
    for (const [did, n] of sc) { const x = byId.get(did); if (x && x.acc.suggestions) sugg.push({ title: x.doc.title, sub: `${n} suggested change${n > 1 ? 's' : ''} from readers`, link: `#doc-${did}-suggestions`, dept: x.doc.dept_code }); }

    /* ----- reviews and subject-matter experts ----- */
    const mine = await db('assignments').join('docs', 'docs.id', 'assignments.doc_id').where({ 'assignments.reviewer_id': u.id }).whereIn('assignments.status', ['open', 'submitted']).whereNull('docs.deleted_at')
      .select('assignments.*', 'docs.title');
    const reviews = mine.filter(a => !a.expert_id).map(a => ({ title: a.title, sub: `${JSON.parse(a.subs).length} subsection${JSON.parse(a.subs).length > 1 ? 's' : ''}${a.change_id ? ' of a change draft' : ''}${a.due_on ? ` · due ${a.due_on}` : ''}`,
      tag: a.status === 'submitted' ? 'Report sent' : a.due_on && a.due_on < T ? 'Overdue' : null, warn: a.status === 'open' && a.due_on && a.due_on < T, link: `#doc-${a.doc_id}${a.change_id ? '-c' + a.change_id : ''}-report` }));
    const expert = mine.filter(a => a.expert_id && a.status === 'open').map(a => ({ title: a.title, sub: `Your regular review is open${a.due_on ? `: report back by ${a.due_on}` : ''}`, warn: !!(a.due_on && a.due_on < T), link: `#doc-${a.doc_id}-expert` }));
    const places = await db('doc_people').join('docs', 'docs.id', 'doc_people.doc_id').where({ 'doc_people.user_id': u.id, 'doc_people.role': 'expert' }).whereNull('docs.deleted_at').select('doc_people.*', 'docs.title');
    for (const r of places) {
      if (!r.next_due || r.next_due > soon || mine.some(a => a.expert_id === r.id)) continue;
      const x = byId.get(r.doc_id), c = x ? await published(x.doc) : null, L = c ? changes.labels(c) : new Map();
      const labs = J(r.subs, []).map(id => (L.get(id) || {}).label).filter(Boolean);
      expert.push({ title: r.title, sub: `${labs.length > 4 ? labs.length + ' subsections' : labs.join(', ')} come due ${r.next_due}`, link: `#doc-${r.doc_id}` });
    }

    /* ----- for everyone ----- */
    // What's changed since your last visit: versions that were published, or took effect, since then.
    const changed = [];
    const vs = ids.length ? await db('doc_versions').whereIn('doc_id', ids).where(q => q.where('published_at', '>', since).orWhere(q2 => q2.where('effective_on', '>', since.slice(0, 10)).andWhere('effective_on', '<=', T)))
      .select('doc_id', 'version', 'edition', 'change_no', 'title', 'published_at', 'effective_on', 'changed', 'full_review') : [];
    const vg = new Map();
    for (const v of vs) { const x = byId.get(v.doc_id); if (!x || !x.acc.readPublished || v.version > (x.doc.published_version || 0)) continue; vg.set(v.doc_id, [...(vg.get(v.doc_id) || []), v]); }
    for (const [did, list] of vg) {
      list.sort((a, b) => a.version - b.version);
      const { doc } = byId.get(did), last = list[list.length - 1], first = list[0];
      const what = list.map(v => `${H.enumLabel(v.edition || 1, v.change_no || 0)}${v.title ? ' (' + v.title + ')' : ''}`);
      const onlyReview = list.every(v => v.full_review && !v.changed);
      changed.push({ title: doc.title, sub: `${onlyReview ? 'Fully reviewed, no changes' : what.length > 2 ? `${what[what.length - 1]} and ${what.length - 1} more` : what.join(', ')} · ${(last.effective_on || String(last.published_at).slice(0, 10))}`,
        link: first.version > 1 && !onlyReview ? `#doc-${did}-since-${first.version - 1}` : `#doc-${did}`, dept: doc.dept_code, at: last.effective_on || last.published_at });
    }
    changed.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // RM-26: changes you're asked to confirm you've read (new joiners are asked here too)
    if (!req.viewAs && H.ackSyncJoiners) await H.ackSyncJoiners(u);
    const acks = [];
    for (const a of (H.acksOf ? await H.acksOf(u) : []).filter(a => !a.acked_at).sort((x, y) => x.due_on.localeCompare(y.due_on))) {
      const soonDue = a.due_on <= addDays(T, 2);
      acks.push({ title: a.title, sub: `${a.label} · ${a.overdue ? `was due ${a.due_on}` : `due ${a.due_on}`}`, tag: a.overdue ? 'Overdue' : null, warn: a.overdue || soonDue, link: `#doc-${a.doc_id}-ack-${a.id}`, at: a.due_on });
      const c = changed.find(x => x.link && x.link.startsWith(`#doc-${a.doc_id}`) && !x.ack);
      if (c) Object.assign(c, { tag: 'Confirm you’ve read it', ack: true, link: `#doc-${a.doc_id}-ack-${a.id}` });
    }
    // Your suggestions: open ones, and those decided in the last 30 days.
    const STATUS = { open: 'Waiting for a decision', accepted: 'Accepted', modified: 'Accepted with changes', done: 'Handled in the draft', declined: 'Declined', withdrawn: 'Withdrawn' };
    const mySg = await db('suggestions').join('docs', 'docs.id', 'suggestions.doc_id').where({ 'suggestions.user_id': u.id }).whereNull('docs.deleted_at')
      .where(q => q.where('suggestions.status', 'open').orWhere('suggestions.decided_at', '>=', new Date(Date.now() - 30 * 864e5).toISOString())).whereNot('suggestions.status', 'withdrawn')
      .orderBy('suggestions.id', 'desc').select('suggestions.*', 'docs.title as doc_title');
    const yours = [];
    for (const r of mySg) { const x = byId.get(r.doc_id); if (!x) continue; yours.push({ title: `${r.doc_title}${(await label(x.doc, r.block)) ? ' · ' + (await label(x.doc, r.block)) : ''}`, sub: STATUS[r.status] || r.status, tag: r.status === 'open' ? null : STATUS[r.status], link: `#doc-${r.doc_id}-mysuggestions` }); }
    // Pinned documents.
    const pins = await db('pins').where({ user_id: u.id }).orderBy('at', 'desc');
    const pinned = pins.map(p => byId.get(p.doc_id)).filter(Boolean).map(({ doc }) => ({ title: doc.title, sub: doc.published_version ? `${doc.dept_code} · published` : `${doc.dept_code} · not published yet`, link: `#doc-${doc.id}`, id: doc.id }));

    // Access managers and admins: a short Needs attention.
    const attn = (await H.attentionFor(u)).map(x => ({ title: x.text, tag: x.dept, link: x.link, warn: true, count: x.count }));

    // Most urgent first. "Action" cards are what someone must do; the rest are for information.
    if (attn.length) cards.push(card('attention', 'Needs attention', attn, { action: true, more: '#admin' }));
    if (signoff.length) cards.push(card('signoff', 'Waiting for your sign-off', signoff, { action: true }));
    if (sentBack.length) cards.push(card('sentback', 'Sent back to you', sentBack, { action: true }));
    if (acks.length) cards.push(card('acks', 'Confirm you’ve read', acks, { action: true }));
    if (reviews.length) cards.push(card('reviews', 'Reviews for you', reviews, { action: reviews.some(r => !r.tag || r.tag === 'Overdue') }));
    if (expert.length) cards.push(card('expert', 'Your parts as subject-matter expert', expert, { action: true }));
    if (reports.length) cards.push(card('reports', 'Review reports that came back', reports, { action: true }));
    if (memoDecide.length) cards.push(card('memodecide', 'Memos needing a decision', memoDecide, { action: true }));
    if (due.length) cards.push(card('due', 'Due for a full review', due, { action: true }));
    if (sugg.length) cards.push(card('suggestions', 'Suggestions waiting for a decision', sugg, { action: true }));
    if (drafts.length) cards.push(card('drafts', 'Drafts you’re working on', drafts));
    if (changed.length) cards.push(card('changed', 'What’s changed since your last visit', changed));
    if (memosLive.length) cards.push(card('memos', 'Memos in effect', memosLive));
    if (yours.length) cards.push(card('yours', 'Your suggestions', yours));
    if (pinned.length) cards.push(card('pinned', 'Pinned', pinned));
    // RM-40: how many things on each document are waiting for this person, for the Documents page
    const needs = {};
    for (const it of [...signoff, ...sentBack, ...acks, ...reviews.filter(r => !r.tag || r.tag === 'Overdue'), ...expert, ...reports, ...memoDecide, ...due, ...sugg]) {
      const m = /^#doc-(\d+)/.exec(it.link || ''); if (m) needs[m[1]] = (needs[m[1]] || 0) + 1;
    }
    res.json({ since, cards, caught_up: !cards.some(c => c.action), needs });
  }));

  /* ----- pins ----- */
  app.put('/api/docs/:id/pin', wrap(async (req, res) => {
    const { doc } = await H.ctxDoc(req, req.params.id);
    await db('pins').where({ user_id: req.user.id, doc_id: doc.id }).del();
    if (req.body.pin) await db('pins').insert({ user_id: req.user.id, doc_id: doc.id, at: now() });
    res.json({ pinned: !!req.body.pin });
  }));

  /* ----- search: titles and text of every document this person can read ----- */
  const plain = t => String(t || '').replace(/\[#=?[^\]]*\]|\[@[^\]]*\]|\[img:[^\]]*\]/g, '').replace(/\*\*|__|\*/g, '').replace(/\s+/g, ' ').trim();
  app.get('/api/search', wrap(async (req, res) => {
    const u = need(req);
    const q = str(req.query.q, 100).toLowerCase();
    if (q.length < 2) return res.json({ q, hits: [] });
    const words = q.split(/\s+/).filter(Boolean);
    const has = t => { const x = t.toLowerCase(); return words.every(w => x.includes(w)); };
    const { docs } = await myDocs(u, req.query.archived === '1');
    const hits = [];
    for (const { doc, acc } of docs) {
      if (has(doc.title)) hits.push({ doc_id: doc.id, doc_title: doc.title, dept: doc.dept_code, where: 'Title', text: doc.title, link: `#doc-${doc.id}`, score: 3, archived: doc.archived_on || undefined });
      // readers search the published text; people who work on the draft search that too
      let c = acc.readPublished && doc.published_version ? await published(doc) : null;
      if (!c && acc.readDraft) c = JSON.parse(doc.draft);
      if (!c) continue;
      c = visibleTo(acc, c).content;
      const L = changes.labels(c);
      let n = 0;
      const walk = (node, sub) => {
        if (n >= 5) return;
        const t = plain(node.text);
        if (t && has(t)) {
          const i = t.toLowerCase().indexOf(words[0]), from = Math.max(0, i - 60);
          hits.push({ doc_id: doc.id, doc_title: doc.title, dept: doc.dept_code, where: (L.get(node.id) || {}).label || '', text: (from ? '…' : '') + t.slice(from, from + 180) + (t.length > from + 180 ? '…' : ''), link: `#doc-${doc.id}-at-${sub}`, score: 1 });
          n++;
        }
        (node.items || []).forEach(x => walk(x, sub));
      };
      for (const s of c.secs) for (const sub of s.subs) {
        if (sub.placeholder) continue;
        if (sub.title && has(sub.title)) { hits.push({ doc_id: doc.id, doc_title: doc.title, dept: doc.dept_code, where: (L.get(sub.id) || {}).label || '', text: sub.title, link: `#doc-${doc.id}-at-${sub.id}`, score: 2 }); n++; }
        sub.blocks.forEach(b => walk(b, sub.id));
      }
    }
    const arch = Object.fromEntries(docs.filter(x => x.doc.archived_at).map(x => [x.doc.id, x.doc.archived_on]));
    hits.forEach(h => { if (arch[h.doc_id]) h.archived = arch[h.doc_id]; });
    // RM-32.6: a document disposed of after its transfer to Records still answers a search for its title
    if (H.disposedHits) hits.push(...await H.disposedHits(u, has));
    hits.sort((a, b) => b.score - a.score);
    res.json({ q, hits: hits.slice(0, 40), more: hits.length > 40 });
  }));
};
