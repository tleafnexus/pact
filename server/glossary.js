'use strict';
// RM-35 Definitions and acronyms. A document's own terms live in its content (content.defs, part of
// the draft, so adding or changing one goes through sign-off and publishing like any other change;
// content.defsIgnore holds words the editor told PACT not to suggest). Shared lists live here: one per
// department (kept by people with Document settings there) and one county-wide (site admins). A shared
// term is used automatically in every document of that department that uses it. When a version is
// published, the shared meanings it uses are copied into it (content.defsShared), so a published
// version never changes underneath; documents pick up a changed shared meaning in their next version.
const { db } = require('./db');
const { makeCtx, can, J } = require('./access');

const now = () => new Date().toISOString();
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// An acronym (no lowercase letters) matches exactly; a word or phrase matches in any capitals.
const termRe = term => new RegExp(`(?<![A-Za-z0-9])${esc(term).replace(/\s+/g, '\\s+')}(?![A-Za-z0-9])`, /[a-z]/.test(term) ? 'gi' : 'g');
const plain = t => String(t || '').replace(/\[#=?[^\]]*\]|\[@[^\]]*\]/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\*\*|__|\*/g, '');
function textOf(c) {
  const out = [];
  const w = its => (its || []).forEach(it => { out.push(plain(it.text)); w(it.items); });
  for (const s of (c && c.secs) || []) { out.push(s.title || ''); for (const u of s.subs || []) { out.push(u.title || ''); for (const b of u.blocks || []) { out.push(plain(b.text)); w(b.items); } } }
  return out.join('\n');
}
const used = (text, term) => termRe(term).test(text);
const key = t => String(t || '').trim().toLowerCase();

// The shared terms that apply to a department's documents: its own list over the county's.
async function sharedFor(deptId) {
  const rows = await db('glossary').where(w => w.whereNull('dept_id').orWhere('dept_id', deptId || 0)).orderBy('term');
  const m = new Map();
  for (const r of rows.filter(r => !r.dept_id)) m.set(key(r.term), { id: r.id, term: r.term, meaning: r.meaning, note: r.note || '', from: 'county' });
  for (const r of rows.filter(r => r.dept_id)) m.set(key(r.term), { id: r.id, term: r.term, meaning: r.meaning, note: r.note || '', from: 'dept', overrides_county: m.has(key(r.term)) });
  return [...m.values()];
}
// What a version being published carries: the shared meanings its text uses that the document
// doesn't define itself.
async function withGlossary(doc, content) {
  const c = JSON.parse(JSON.stringify(content || {}));
  delete c.defsSuggest; // suggestions waiting from an import are for the editors, not the version
  const own = new Set((c.defs || []).map(d => key(d.term))), text = textOf(c);
  c.defsShared = (await sharedFor(doc.dept_id)).filter(s => !own.has(key(s.term)) && used(text, s.term)).map(s => ({ term: s.term, meaning: s.meaning, note: s.note, from: s.from }));
  return c;
}

function mount(app, H) {
  const { wrap, need, fail, str, audit } = H;
  H.withGlossary = withGlossary;
  H.sharedGlossary = sharedFor;
  const out = r => ({ id: r.id, dept_id: r.dept_id, term: r.term, meaning: r.meaning, note: r.note || '', updated_at: r.updated_at });
  async function mayKeep(req, deptId) {
    const u = need(req);
    if (!deptId) { if (!u.is_admin) fail(403, 'Only site admins keep the county-wide list.'); return; }
    const ctx = await makeCtx(u);
    if (!u.is_admin && !can(ctx, deptId, 'settings')) fail(403, 'You need Document settings in this department to change its list.');
  }
  // The county list and a department's list, with what this person may change.
  app.get('/api/glossary', wrap(async (req, res) => {
    const u = need(req), dept = Number(req.query.dept) || null, ctx = await makeCtx(u);
    const county = await db('glossary').whereNull('dept_id').orderBy('term');
    const mine = dept ? await db('glossary').where({ dept_id: dept }).orderBy('term') : [];
    res.json({ county: county.map(out), dept: mine.map(out), shared: dept ? await sharedFor(dept) : county.map(r => ({ ...out(r), from: 'county' })),
      can: { county: !!u.is_admin, dept: !!dept && (!!u.is_admin || can(ctx, dept, 'settings')) } });
  }));
  // Which documents use a term (to show before a shared meaning changes).
  async function uses(term, deptId) {
    let q = db('docs').join('departments', 'departments.id', 'docs.dept_id').whereNull('docs.deleted_at').whereNull('docs.archived_at').select('docs.id', 'docs.title', 'docs.draft', 'docs.dept_id', 'departments.code');
    if (deptId) q = q.where('docs.dept_id', deptId);
    const out = [];
    for (const d of await q) {
      const c = J(d.draft, null); if (!c) continue;
      if ((c.defs || []).some(x => key(x.term) === key(term))) continue; // it has its own meaning
      if (used(textOf(c), term)) out.push({ id: d.id, title: d.title, dept: d.code });
    }
    return out;
  }
  app.get('/api/glossary/uses', wrap(async (req, res) => {
    need(req);
    const term = str(req.query.term, 120); if (!term) fail(400, 'Which term?');
    res.json(await uses(term, Number(req.query.dept) || null));
  }));
  function clean(b) {
    const term = str(b.term, 120), meaning = str(b.meaning, 2000), note = str(b.note, 1000) || null;
    if (!term) fail(400, 'Give the term.'); if (!meaning) fail(400, 'Give its meaning.');
    return { term, meaning, note };
  }
  app.post('/api/glossary', wrap(async (req, res) => {
    const deptId = Number(req.body.dept_id) || null;
    await mayKeep(req, deptId);
    const v = clean(req.body);
    const dup = await db('glossary').where(w => (deptId ? w.where({ dept_id: deptId }) : w.whereNull('dept_id'))).whereRaw('lower(term) = ?', [key(v.term)]).first();
    if (dup) fail(409, `“${dup.term}” is already on this list. Change it there instead.`);
    const [id] = await db('glossary').insert({ dept_id: deptId, ...v, created_by: req.user.id, updated_by: req.user.id, updated_at: now() });
    await audit(req, deptId, 'glossary.add', `glossary:${id}`, { list: deptId ? 'department' : 'county', ...v });
    res.json({ ok: true, id });
  }));
  app.put('/api/glossary/:id', wrap(async (req, res) => {
    const r = await db('glossary').where({ id: Number(req.params.id) }).first();
    if (!r) fail(404, 'That term isn’t on the list.');
    await mayKeep(req, r.dept_id);
    const v = clean(req.body);
    await db('glossary').where({ id: r.id }).update({ ...v, updated_by: req.user.id, updated_at: now() });
    await audit(req, r.dept_id, 'glossary.change', `glossary:${r.id}`, { before: { term: r.term, meaning: r.meaning }, after: v });
    res.json({ ok: true });
  }));
  app.delete('/api/glossary/:id', wrap(async (req, res) => {
    const r = await db('glossary').where({ id: Number(req.params.id) }).first();
    if (!r) fail(404, 'That term isn’t on the list.');
    await mayKeep(req, r.dept_id);
    await db('glossary').where({ id: r.id }).del();
    await audit(req, r.dept_id, 'glossary.remove', `glossary:${r.id}`, { term: r.term, meaning: r.meaning });
    res.json({ ok: true });
  }));
}
module.exports = { mount, termRe, textOf, used, withGlossary, sharedFor };
