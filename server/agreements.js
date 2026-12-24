'use strict';
// RM-39 (first part) Reference documents: agreements approved outside PACT, such as collective
// bargaining agreements, brought in as read-only references for every account. The signed agreement
// governs; PACT's text is a searchable copy of it, so the work here is getting the copy right:
//  - an agreement is a document of type "agreement", published as it's brought in (from Word or the
//    agreement exchange file, docs/agreement-exchange-format.md) and never edited through drafts,
//    change drafts, suggestions, reviews, approval chains or memos. Its numbering follows the agreement
//    (Article 12, Section 3), kept on each article (sec.num) and section (sub.num).
//  - it's tied to a union from the site-wide list, has a term, and keeps the signed PDF (and can link
//    to the county's official copy).
//  - proofreading is by article: someone with "Correct reference documents" compares the article with
//    the signed PDF page and marks it proofread; union representatives can add "Looks right to me".
//  - transcription corrections fix the copy to match the signed agreement: in place, no new edition or
//    change marks, each recorded (page checked, old and new text, who, when).
//  - readers report transcription errors instead of suggesting changes; correctors fix or answer them.
const { db } = require('./db');
const N = require('./notify');
const { J, makeCtx, can, deptsWith, today } = require('./access');

const now = () => new Date().toISOString();
const uname = u => (u ? (u.code ? `${u.name} (${u.code})` : u.name) : '');
// "Article 3", "Appendix B", or a part's title (such as the opening "Agreement")
const partName = s => (!s ? '' : s.kind === 'appendix' ? `Appendix ${s.num}` : s.num ? `Article ${s.num}` : s.title || 'the opening');

// Every text in an agreement a correction can reach: article and section titles, paragraphs, list items.
function findNode(content, id) {
  for (const s of content.secs || []) {
    if (s.id === id) return { obj: s, field: 'title', sec: s };
    for (const u of s.subs || []) {
      if (u.id === id) return { obj: u, field: 'title', sec: s };
      const walk = items => { for (const it of items || []) { if (it.id === id) return it; const r = walk(it.items); if (r) return r; } return null; };
      for (const b of u.blocks || []) {
        if (b.id === id) return { obj: b, field: 'text', sec: s };
        const it = walk(b.items);
        if (it) return { obj: it, field: 'text', sec: s };
      }
    }
  }
  return null;
}
// Article and section numbers from headings such as "ARTICLE 12 – HOURS OF WORK" or "Section 3. Overtime".
const ART = /^\s*article\s+([0-9]+[A-Za-z]?|[IVXLC]+)\b[\s.:\-–—]*(.*)$/i, SEC = /^\s*(?:section|sec\.)\s+([0-9]+(?:\.[0-9]+)*[A-Za-z]?)\b[\s.:\-–—]*(.*)$/i, NUM = /^\s*([0-9]+(?:\.[0-9]+)*)[.)]?\s+(.+)$/;
function numbered(content) {
  (content.secs || []).forEach((s, i) => {
    if (s.num === undefined || s.num === null) { const m = ART.exec(s.title || '') || NUM.exec(s.title || ''); if (m) { s.num = m[1]; s.title = m[2].trim() || s.title; } else s.num = String(i + 1); }
    (s.subs || []).forEach((u, j) => {
      if (u.num === undefined) { const m = SEC.exec(u.title || '') || NUM.exec(u.title || ''); if (m) { u.num = m[1]; u.title = m[2].trim(); } else u.num = (s.subs.length > 1 || u.title) ? String(j + 1) : ''; }
      u.by = u.by || ''; u.date = u.date || '';
    });
  });
  return content;
}

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc, getDoc, docLink } = H;
  const isAgr = doc => doc && doc.type === 'agreement';

  // Who corrects: site admins and anyone with "Correct reference documents" in the agreement's department.
  async function correctors(doc) {
    const ids = new Set((await db('users').where({ is_admin: true, active: true }).select('id')).map(u => u.id));
    (await N.deptMembers(doc.dept_id, 'correct')).forEach(id => ids.add(id));
    return [...ids];
  }
  // Union representatives for this agreement's union: read access to a department under that union (RM-05).
  async function isRep(user, doc) {
    if (!doc.agr_union_id) return null;
    const g = await db('grants').where({ user_id: user.id, union_id: doc.agr_union_id, revoked: false }).andWhere('expires_on', '>=', today()).first();
    return g ? await db('unions').where({ id: doc.agr_union_id }).first() : null;
  }
  async function agreementDoc(req, id, needCorrect) {
    const { doc, acc } = await ctxDoc(req, id);
    if (!isAgr(doc)) fail(404, 'That isn’t an agreement.');
    if (needCorrect && !acc.correct) fail(403, 'Only people with Correct reference documents can do that.');
    return { doc, acc };
  }
  // The published copy and the draft are kept the same: corrections change both, in place.
  async function saveContent(doc, content) {
    const v = doc.published_version || 1;
    await db('doc_versions').where({ doc_id: doc.id, version: v }).update({ content: JSON.stringify(content) });
    await db('docs').where({ id: doc.id }).update({ draft: JSON.stringify(content), updated_at: now() });
  }
  const current = async doc => J((await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version || 1 }).first() || {}).content, { secs: [] });

  // What the document view needs: union, term, signed copy, and each article's proofreading.
  H.agreementInfo = async (req, doc, acc) => {
    if (!isAgr(doc)) return null;
    const union = doc.agr_union_id ? await db('unions').where({ id: doc.agr_union_id }).first() : null;
    const arts = await db('agr_articles').where({ doc_id: doc.id });
    const confirms = await db('agr_confirms').where({ doc_id: doc.id }).orderBy('id');
    const content = await current(doc);
    const articles = {};
    for (const s of content.secs || []) {
      const a = arts.find(x => x.sec_id === s.id) || {};
      articles[s.id] = { page: a.page || null, proofread_by: a.proofread_name || null, proofread_at: a.proofread_at || null, corrected_by: a.corrected_name || null, corrected_at: a.corrected_at || null,
        confirms: confirms.filter(c => c.sec_id === s.id).map(c => ({ name: c.name, union: c.union_name, at: c.at })) };
    }
    const total = (content.secs || []).length, done = Object.values(articles).filter(a => a.proofread_at).length;
    const rep = req.user ? await isRep(req.user, doc) : null;
    return { union: union ? { id: union.id, name: union.name, code: union.code, label: uname(union) } : null, term_start: doc.agr_term_start, term_end: doc.agr_term_end, signed_on: doc.agr_signed_on,
      signed_file: doc.agr_signed_file, official_url: doc.agr_official_url, source: doc.agr_source, articles, proofread: { done, total }, rep: !!rep,
      open_reports: acc.correct ? await db('agr_reports').where({ doc_id: doc.id, status: 'open' }).count('* as n').first().then(r => Number(r.n)) : undefined };
  };
  H.isAgreement = isAgr;

  // The Agreements page: every agreement, by union, with its term and how much is proofread.
  app.get('/api/agreements', wrap(async (req, res) => {
    const u = need(req);
    const ctx = await makeCtx(u);
    const docs = await db('docs').where({ type: 'agreement' }).whereNull('deleted_at').whereNull('archived_at').whereNotNull('published_version');
    const unions = await db('unions');
    // the unions of the departments this person belongs to (Union shop, RM-05.1)
    const mine = new Set();
    for (const d of await db('departments')) if (ctx.perms[d.id]) J(d.union_ids, []).forEach(id => mine.add(id));
    const out = [];
    for (const d of docs) {
      const c = J((await db('doc_versions').where({ doc_id: d.id, version: d.published_version }).first() || {}).content, { secs: [] });
      const done = await db('agr_articles').where({ doc_id: d.id }).whereNotNull('proofread_at').count('* as n').first();
      const un = unions.find(x => x.id === d.agr_union_id);
      out.push({ id: d.id, title: d.title, union: un ? uname(un) : '', union_id: d.agr_union_id, term_start: d.agr_term_start, term_end: d.agr_term_end, current: !d.agr_term_end || d.agr_term_end >= today(),
        proofread: { done: Number(done.n), total: (c.secs || []).length }, official_url: d.agr_official_url, signed_file: d.agr_signed_file, mine: mine.has(d.agr_union_id) });
    }
    out.sort((a, b) => a.union.localeCompare(b.union) || String(b.term_start || '').localeCompare(String(a.term_start || '')));
    res.json({ agreements: out, can_add: (await deptsWith(ctx, 'correct')).length > 0 });
  }));

  async function checkFields(b) {
    const out = {};
    if (b.union_id !== undefined) { const un = b.union_id ? await db('unions').where({ id: Number(b.union_id) }).first() : null; if (!un) fail(400, 'Choose the union from the list.'); out.agr_union_id = un.id; }
    for (const [k, col] of [['term_start', 'agr_term_start'], ['term_end', 'agr_term_end'], ['signed_on', 'agr_signed_on']]) if (b[k] !== undefined) { if (b[k] && !isDate(b[k])) fail(400, 'Dates are written like 2026-07-01.'); out[col] = b[k] || null; }
    if (out.agr_term_start && out.agr_term_end && out.agr_term_end < out.agr_term_start) fail(400, 'The term ends before it starts.');
    if (b.official_url !== undefined) { const u = str(b.official_url, 500); if (u && !/^https?:\/\//i.test(u)) fail(400, 'The official copy link has to start with https://'); out.agr_official_url = u || null; }
    return out;
  }

  // Bringing one in: created and published as it stands; then it's proofread and corrected, never drafted.
  app.post('/api/agreements', wrap(async (req, res) => {
    const u = need(req);
    const b = req.body || {};
    const deptId = Number(b.dept_id);
    const ctx = await makeCtx(u);
    if (!(await db('departments').where({ id: deptId }).first())) fail(400, 'Choose the department that keeps it (such as Human Resources).');
    if (!can(ctx, deptId, 'correct')) fail(403, 'You need Correct reference documents in that department to bring in an agreement.');
    const title = str(b.title, 200);
    if (!title) fail(400, 'Give the agreement a title.');
    if (!b.union_id) fail(400, 'Choose the union from the list.');
    const fields = await checkFields(b);
    if (!b.content || !Array.isArray(b.content.secs) || !b.content.secs.length) fail(400, 'Nothing came through from the file: an agreement needs at least one article.');
    const content = numbered({ meta: {}, refs: [], secs: b.content.secs });
    const source = ['electronic', 'scan', 'json', 'pdf'].includes(b.source) ? b.source : 'electronic';
    // RM-39.6: replacing an older agreement (checked before anything is made)
    if (b.replaces) { const o = await db('docs').where({ id: Number(b.replaces), type: 'agreement' }).whereNull('deleted_at').first(); if (!o) fail(400, 'Choose the agreement this one replaces.'); }
    let id;
    await db.transaction(async trx => {
      id = await H.createDoc(trx, { userId: u.id, deptId, title, type: 'agreement', visibility: 'all', content });
      const row = await trx('docs').where({ id }).first();
      await trx('docs').where({ id }).update({ ...fields, agr_source: source, header: JSON.stringify({ ...J(row.header, {}), appr: false, toc: true, cover: true, doc: 'Agreement' }) });
      await trx('doc_versions').insert({ doc_id: id, version: 1, content: JSON.stringify(content), note: `Brought into PACT ${source === 'electronic' ? 'from the electronic original' : source === 'json' ? 'from an agreement exchange file' : source === 'pdf' ? 'from a PDF' : 'from a scan, read with OCR'}.`,
        published_by: u.id, published_at: now(), effective_on: fields.agr_term_start || null, edition: 1, change_no: 0, changed: 0, title: str(b.version_name, 120) || 'Signed agreement' });
      await trx('docs').where({ id }).update({ published_version: 1, draft_state: 'editing' });
    });
    await audit(req, deptId, 'agreement.add', `doc:${id}`, { title, source, articles: content.secs.length });
    if (b.replaces) await H.agreementReplaces(req, id, b.replaces);
    res.json({ ok: true, id });
  }));

  app.put('/api/agreements/:id', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id, true);
    const b = req.body || {};
    const up = await checkFields(b);
    if (b.title !== undefined) { up.title = str(b.title, 200); if (!up.title) fail(400, 'Give the agreement a title.'); }
    if (b.signed_file !== undefined) {
      const f = b.signed_file ? await db('files').where({ id: String(b.signed_file), doc_id: doc.id }).first() : null;
      if (b.signed_file && (!f || f.mime !== 'application/pdf')) fail(400, 'Attach the signed agreement as a PDF.');
      up.agr_signed_file = f ? f.id : null;
    }
    if (Object.keys(up).length) await db('docs').where({ id: doc.id }).update(up);
    await audit(req, doc.dept_id, 'agreement.edit', `doc:${doc.id}`, Object.keys(up));
    res.json({ ok: true });
  }));

  // RM-39.3: mark an article proofread against the signed PDF (with the page it's on).
  app.post('/api/agreements/:id/articles/:sid/proofread', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id, true);
    const sid = str(req.params.sid, 40);
    const c = await current(doc);
    if (!(c.secs || []).some(s => s.id === sid)) fail(404, 'That article isn’t in the agreement.');
    const page = Number(req.body.page) > 0 ? Math.floor(Number(req.body.page)) : null;
    const row = { doc_id: doc.id, sec_id: sid, page, proofread_by: req.user.id, proofread_name: req.user.name, proofread_at: now() };
    if (await db('agr_articles').where({ doc_id: doc.id, sec_id: sid }).first()) await db('agr_articles').where({ doc_id: doc.id, sec_id: sid }).update(row);
    else await db('agr_articles').insert(row);
    await audit(req, doc.dept_id, 'agreement.proofread', `doc:${doc.id}`, { article: (c.secs.find(s => s.id === sid) || {}).num, page });
    res.json({ ok: true });
  }));
  // "Looks right to me" from a union representative: a record, not an approval.
  app.post('/api/agreements/:id/articles/:sid/confirm', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id);
    const un = await isRep(req.user, doc);
    if (!un) fail(403, 'Only representatives of this agreement’s union can add that.');
    const sid = str(req.params.sid, 40);
    if (!(await current(doc)).secs.some(s => s.id === sid)) fail(404, 'That article isn’t in the agreement.');
    if (!(await db('agr_confirms').where({ doc_id: doc.id, sec_id: sid, user_id: req.user.id }).first()))
      await db('agr_confirms').insert({ doc_id: doc.id, sec_id: sid, user_id: req.user.id, name: req.user.name, union_name: un.code || un.name, at: now() });
    await audit(req, doc.dept_id, 'agreement.confirm', `doc:${doc.id}`, { article: sid });
    res.json({ ok: true });
  }));

  // RM-39.4: transcription corrections, in place; each recorded with the page it was checked against.
  app.post('/api/agreements/:id/correct', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id, true);
    const list = Array.isArray(req.body.changes) ? req.body.changes.slice(0, 500) : [];
    if (!list.length) fail(400, 'Nothing to correct.');
    const page = Number(req.body.page) > 0 ? Math.floor(Number(req.body.page)) : null;
    const c = await current(doc);
    const done = [];
    for (const ch of list) {
      const n = findNode(c, String(ch.id || ''));
      if (!n) fail(404, 'Part of that text isn’t in the agreement any more. Reload and try again.');
      const text = typeof ch.text === 'string' ? ch.text.slice(0, 20000) : '';
      if (n.field === 'title') { if (!text.trim()) fail(400, 'A title can’t be empty.'); }
      const old = n.obj[n.field] || '';
      if (old === text) continue;
      n.obj[n.field] = text;
      delete n.obj.ocr_low; // checked by a person now
      done.push({ sec: n.sec, id: ch.id, old, text });
    }
    if (!done.length) return res.json({ ok: true, corrected: 0 });
    await saveContent(doc, c);
    const at = now();
    for (const d of done) {
      await db('agr_corrections').insert({ doc_id: doc.id, sec_id: d.sec.id, node_id: d.id, page, old_text: d.old, new_text: d.text, by_id: req.user.id, by_name: req.user.name, at });
      const a = await db('agr_articles').where({ doc_id: doc.id, sec_id: d.sec.id }).first();
      if (a) await db('agr_articles').where({ doc_id: doc.id, sec_id: d.sec.id }).update({ corrected_name: req.user.name, corrected_at: at, page: a.page || page });
      else await db('agr_articles').insert({ doc_id: doc.id, sec_id: d.sec.id, page, corrected_name: req.user.name, corrected_at: at });
    }
    await audit(req, doc.dept_id, 'agreement.correct', `doc:${doc.id}`, { corrections: done.length, page, articles: [...new Set(done.map(d => d.sec.num))] });
    res.json({ ok: true, corrected: done.length });
  }));
  app.get('/api/agreements/:id/corrections', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id);
    const c = await current(doc);
    const rows = await db('agr_corrections').where({ doc_id: doc.id }).orderBy('id', 'desc').limit(500);
    const am = new Map((await db('agr_amendments').where({ doc_id: doc.id })).map(a => [`amendment:${a.id}`, a.title]));
    res.json(rows.map(r => ({ article: am.get(r.sec_id) || partName(c.secs.find(s => s.id === r.sec_id)) || 'An earlier version', page: r.page, old: r.old_text, text: r.new_text, by: r.by_name, at: r.at })));
  }));

  // RM-39.5: readers report transcription errors; correctors fix them or say why not.
  app.post('/api/agreements/:id/reports', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id);
    const c = await current(doc);
    const n = findNode(c, String(req.body.node || ''));
    if (!n) fail(404, 'Point at the text in the agreement.');
    const says = str(req.body.says, 4000);
    if (says.length < 2) fail(400, 'Say what the signed copy says.');
    const page = Number(req.body.page) > 0 ? Math.floor(Number(req.body.page)) : null;
    const [id] = await db('agr_reports').insert({ doc_id: doc.id, sec_id: n.sec.id, node_id: req.body.node, quote: String(n.obj[n.field] || '').slice(0, 2000), says, page, user_id: req.user.id, user_name: req.user.name, status: 'open', created_at: now() });
    await audit(req, doc.dept_id, 'agreement.report', `doc:${doc.id}`, { article: n.sec.num, page });
    await N.notify((await correctors(doc)).filter(i => i !== req.user.id), { cat: 'suggestions', kind: 'agreement.report', actor: req.user.id, doc_id: doc.id, link: `${docLink(doc.id)}-reports`,
      title: `${req.user.name} reported a transcription error in ${partName(n.sec)} of “${doc.title}”` });
    res.json({ ok: true, id });
  }));
  app.get('/api/agreements/:id/reports', wrap(async (req, res) => {
    const { doc, acc } = await agreementDoc(req, req.params.id);
    const q = db('agr_reports').where({ doc_id: doc.id }).orderBy('id', 'desc');
    if (!acc.correct) q.andWhere({ user_id: req.user.id });
    const c = await current(doc);
    res.json((await q).map(r => ({ id: r.id, article: partName(c.secs.find(s => s.id === r.sec_id)), node: r.node_id, quote: r.quote, says: r.says, page: r.page, by: r.user_name, at: r.created_at, status: r.status, answer: r.answer, decided_by: r.decided_by_name, decided_at: r.decided_at })));
  }));
  app.post('/api/agreements/:id/reports/:rid', wrap(async (req, res) => {
    const { doc } = await agreementDoc(req, req.params.id, true);
    const r = await db('agr_reports').where({ id: Number(req.params.rid), doc_id: doc.id }).first();
    if (!r) fail(404, 'That report is gone.');
    if (r.status !== 'open') fail(409, 'That report has already been answered.');
    const status = req.body.status === 'fixed' ? 'fixed' : 'declined';
    const answer = str(req.body.answer, 2000);
    if (status === 'declined' && answer.length < 3) fail(400, 'Say why the text stays as it is.');
    await db('agr_reports').where({ id: r.id }).update({ status, answer: answer || null, decided_by_name: req.user.name, decided_at: now() });
    await audit(req, doc.dept_id, `agreement.report.${status}`, `doc:${doc.id}`, { report: r.id });
    await N.notify(r.user_id, { cat: 'suggestions', kind: `agreement.report.${status}`, actor: req.user.id, doc_id: doc.id, link: docLink(doc.id),
      title: status === 'fixed' ? `The transcription error you reported in “${doc.title}” was corrected` : `The text you reported in “${doc.title}” stays as it is`, body: answer || null });
    res.json({ ok: true });
  }));
}

module.exports = { mount, findNode, numbered };
