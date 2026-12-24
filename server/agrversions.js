'use strict';
// RM-39.9 to 39.11: new signed versions of an agreement (a reopener, or the whole agreement again).
// The file is matched to the current proofread copy article by article. Identical articles keep their
// text, ids and proofread status. Differences are decided one by one, like suggested changes: accept
// (a negotiated change), change before accepting, or reject (an import error: the proofread wording
// stays). Only then does the new version go live, with only the changed articles needing proofreading.
// For a reopener only the reopened articles (or numbered parts) are compared; anything else that
// differs can only be an import error, so it's listed and ignored unless brought in on purpose.
const crypto = require('crypto');
const { db } = require('./db');
const N = require('./notify');

const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const now = () => new Date().toISOString();
const nid = () => crypto.randomBytes(6).toString('base64').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8).padEnd(8, 'x');
// Word and exchange files differ in quotes, dashes and spaces; those aren't negotiated changes.
const norm = t => String(t || '').replace(/[\u2018\u2019\u201B]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
const artKey = s => (s.num ? `${s.kind === 'appendix' ? 'A' : 'N'}:${String(s.num).toUpperCase()}` : `T:${norm(s.title).toUpperCase()}`);
const partName = s => (!s ? '' : s.kind === 'appendix' ? `Appendix ${s.num}` : s.num ? `Article ${s.num}` : s.title || 'Untitled part');

// An article as a flat list of units: its title, then each section, paragraph and list item in order.
function units(sec) {
  const strip = (o, drop) => { const c = { ...o }; drop.forEach(k => delete c[k]); return c; };
  const out = [{ k: 'title', d: 0, id: sec.id, num: sec.num || '', text: sec.title || '', node: strip(sec, ['subs', 'title']) }];
  const walk = (items, d) => (items || []).forEach(it => { out.push({ k: 'item', d, id: it.id, num: it.num || '', text: it.text || '', node: strip(it, ['items', 'text']) }); walk(it.items, d + 1); });
  for (const u of sec.subs || []) {
    if (u.title || u.num) out.push({ k: 'sub', d: 0, id: u.id, num: u.num || '', text: u.title || '', node: strip(u, ['blocks', 'title']) });
    else out.push({ k: 'sub', d: 0, id: u.id, num: '', text: '', node: strip(u, ['blocks', 'title']), quiet: true });
    for (const b of u.blocks || []) { out.push({ k: 'block', d: 0, id: b.id, num: b.num || '', text: b.text || '', node: strip(b, ['items', 'text']) }); walk(b.items, 1); }
  }
  return out;
}
const ukey = u => `${u.k}|${u.d}|${norm(u.text)}`;
// Differences between two unit lists: same, changed (old -> new), added, removed.
function diffUnits(A, B) {
  const n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = ukey(A[i]) === ukey(B[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const raw = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && ukey(A[i]) === ukey(B[j])) { raw.push({ op: 'same', old: A[i], new: B[j] }); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { raw.push({ op: 'added', new: B[j] }); j++; }
    else { raw.push({ op: 'removed', old: A[i] }); i++; }
  }
  // pair removed and added units of the same kind in a run as one changed unit
  const ops = [];
  for (let k = 0; k < raw.length;) {
    if (raw[k].op === 'same') { ops.push(raw[k]); k++; continue; }
    const run = []; while (k < raw.length && raw[k].op !== 'same') run.push(raw[k++]);
    const rem = run.filter(x => x.op === 'removed'), used = new Set();
    for (const x of run) {
      if (x.op === 'added') {
        const r = rem.find(y => !used.has(y) && y.old.k === x.new.k && y.old.d === x.new.d);
        if (r) { used.add(r); ops.push({ op: 'changed', old: r.old, new: x.new }); } else ops.push(x);
      }
    }
    // removed ones that weren't paired go where they were
    rem.filter(y => !used.has(y)).forEach(y => ops.push(y));
  }
  return ops.filter(o => !(o.op !== 'same' && (o.old || o.new).quiet && !(o.new || o.old).text));
}
// The numbered part a unit belongs to (12.3, or the nearest numbered unit before it).
function anchors(ops) {
  let last = '';
  return ops.map(o => { const u = o.new || o.old; if (u.num) last = String(u.num); return last; });
}
// Rebuild an article from units.
function build(list) {
  const t = list.find(u => u.k === 'title');
  const sec = { ...(t ? t.node : {}), title: t ? t.text : '', subs: [] };
  let sub = null; const stack = [];
  for (const u of list) {
    if (u.k === 'title') continue;
    if (u.k === 'sub') { sub = { ...u.node, title: u.text, blocks: [] }; sec.subs.push(sub); stack.length = 0; continue; }
    if (!sub) { sub = { id: nid(), num: '', title: '', by: '', date: '', restricted: false, blocks: [] }; sec.subs.push(sub); }
    if (u.k === 'block') { const b = { ...u.node, text: u.text, items: [] }; sub.blocks.push(b); stack.length = 0; stack[0] = b; continue; }
    // a list item, under the paragraph or item before it
    let parent = stack[u.d - 1] || stack[stack.length - 1];
    if (!parent) { parent = { id: nid(), type: 'p', text: '', items: [] }; sub.blocks.push(parent); stack[0] = parent; }
    const it = { ...u.node, text: u.text, items: [] }; (parent.items = parent.items || []).push(it); stack[u.d] = it; stack.length = u.d + 1;
  }
  return sec;
}
// A new unit takes the id of the old one it replaces, so links to that paragraph keep working.
const keepId = (o, n) => ({ ...n, id: o.id, node: { ...n.node, id: o.id } });

// "19, 21.3, Appendix B" -> which articles were reopened, and within an article which numbered parts.
function parseReopened(txt) {
  const out = [];
  for (const raw of String(txt || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean)) {
    let m;
    if ((m = /^(?:appendix|app\.?)\s+([A-Z0-9]+)$/i.exec(raw))) out.push({ art: `A:${m[1].toUpperCase()}`, part: null, label: `Appendix ${m[1].toUpperCase()}` });
    else if ((m = /^(?:article|art\.?)?\s*([0-9]+[A-Za-z]?|[IVXLC]+)(?:\.([0-9][0-9A-Za-z.]*))?$/i.exec(raw))) {
      const a = m[1].toUpperCase();
      out.push({ art: `N:${a}`, part: m[2] ? `${a}.${m[2]}` : null, label: m[2] ? `${a}.${m[2]}` : `Article ${a}` });
    } else throw Object.assign(new Error(`“${raw}” isn’t an article or numbered part. Write them like 19, 21.3 or Appendix B.`), { status: 400 });
  }
  return out;
}

// Compare the file with the current copy. Returns the articles with their differences.
function compare(cur, inc, kind, reopened) {
  const C = new Map(cur.secs.map(s => [artKey(s), s])), I = new Map(inc.secs.map(s => [artKey(s), s]));
  const want = kind === 'reopener' ? new Map() : null;
  if (want) for (const r of reopened) { if (!want.has(r.art)) want.set(r.art, []); if (r.part) want.get(r.art).push(r.part); else want.get(r.art).all = true; }
  const arts = [], outside = [];
  const diffsFor = (c, i) => diffUnits(units(c), units(i));
  for (const s of inc.secs) {
    const k = artKey(s), c = C.get(k);
    if (!c) {
      if (want && !want.has(k)) { outside.push({ key: k, name: partName(s), what: 'new', count: 1 }); continue; }
      arts.push({ key: k, name: partName(s), status: 'new', ops: [{ op: 'newart', new: s }] });
      continue;
    }
    const ops = diffsFor(c, s), diff = ops.filter(o => o.op !== 'same');
    if (!diff.length) { arts.push({ key: k, sec_id: c.id, name: partName(c), status: 'same', ops: [] }); continue; }
    if (want) {
      const w = want.get(k);
      if (!w) { outside.push({ key: k, sec_id: c.id, name: partName(c), what: 'changed', count: diff.length }); arts.push({ key: k, sec_id: c.id, name: partName(c), status: 'same', ops: [], outside: true }); continue; }
      if (!w.all) { // only the reopened numbered parts of this article
        const an = anchors(ops), inPart = an.map(a => w.some(p => a === p || a.startsWith(p + '.')));
        const keep = ops.map((o, x) => (o.op === 'same' || inPart[x] ? o : o.op === 'added' ? null : { op: 'same', old: o.old, new: o.old, ignored: true })).filter(Boolean);
        const n = keep.filter(o => o.op !== 'same').length, ignored = diff.length - n;
        if (ignored) outside.push({ key: k, sec_id: c.id, name: partName(c), what: 'outside the reopened parts', count: ignored });
        arts.push({ key: k, sec_id: c.id, name: partName(c), status: n ? 'changed' : 'same', ops: n ? keep : [], parts: w });
        continue;
      }
    }
    arts.push({ key: k, sec_id: c.id, name: partName(c), status: 'changed', ops });
  }
  for (const s of cur.secs) {
    const k = artKey(s);
    if (I.has(k)) continue;
    if (want) { if (want.has(k)) throw Object.assign(new Error(`${partName(s)} was reopened, but it isn’t in the file.`), { status: 400 }); continue; }
    arts.push({ key: k, sec_id: s.id, name: partName(s), status: 'removed', ops: [{ op: 'delart', old: s }] });
  }
  if (want) for (const k of want.keys()) if (!C.has(k) && !I.has(k)) throw Object.assign(new Error(`${k.slice(2)} was reopened, but it isn’t in the file or the agreement.`), { status: 400 });
  return { arts, outside };
}

// What the reviewer sees for each difference.
// Words OCR wasn't sure of in a difference's new text (RM-39.11: checked first).
function lowOf(o) {
  if (o.op === 'newart') return [...new Set(units(o.new).flatMap(u => u.node.ocr_low || []))];
  const u = o.new; if (!u || !u.node || !u.node.ocr_low) return [];
  return u.node.ocr_low.filter(w => (u.text || '').includes(w));
}
function view(cmp) {
  const V = cmp.arts.filter(a => a.status !== 'same').map(a => ({ key: a.key, sec_id: a.sec_id || null, name: a.name, status: a.status,
    diffs: a.ops.map((o, i) => ({ i, o })).filter(x => x.o.op !== 'same').map(({ i, o }) => ({
      key: `${a.key}#${i}`, op: o.op, kind: o.op === 'newart' || o.op === 'delart' ? 'article' : (o.new || o.old).k,
      label: o.op === 'newart' ? `New: ${partName(o.new)}${o.new.title ? '. ' + o.new.title : ''}` : o.op === 'delart' ? `Not in the file: ${partName(o.old)}${o.old.title ? '. ' + o.old.title : ''}` : ((o.new || o.old).num || ''),
      old: o.op === 'newart' ? null : o.op === 'delart' ? units(o.old).map(u => u.text).filter(Boolean).join('\n') : o.old ? o.old.text : null,
      new: o.op === 'delart' ? null : o.op === 'newart' ? units(o.new).map(u => u.text).filter(Boolean).join('\n') : o.new ? o.new.text : null, low: lowOf(o) })) }));
  // differences touching words OCR wasn't sure of come first, in each article and across them
  V.forEach(a => { a.low = a.diffs.some(d => d.low.length); a.diffs.sort((x, y) => (y.low.length ? 1 : 0) - (x.low.length ? 1 : 0)); });
  return V.sort((x, y) => (y.low ? 1 : 0) - (x.low ? 1 : 0));
}

// The new version, from the decisions.
function apply(cur, inc, cmp, dec, kind) {
  const byKey = new Map(cmp.arts.map(a => [a.key, a]));
  const make = a => {
    const c = cur.secs.find(s => s.id === a.sec_id);
    if (a.status === 'same') return c;
    const ops = a.ops;
    if (a.status === 'new') { const d = dec[`${a.key}#0`]; return d && d.d !== 'reject' ? ops[0].new : null; }
    if (a.status === 'removed') { const d = dec[`${a.key}#0`]; return d && d.d === 'accept' ? null : c; }
    const list = [];
    ops.forEach((o, i) => {
      const d = dec[`${a.key}#${i}`] || {}, txt = u => (d.d === 'edit' ? { ...u, text: String(d.text || '') } : u);
      if (o.op === 'same') list.push(o.old);
      else if (o.op === 'changed') list.push(d.d === 'reject' ? o.old : txt(keepId(o.old, o.new)));
      else if (o.op === 'added') { if (d.d !== 'reject') list.push(txt(o.new)); }
      else if (o.op === 'removed') { if (d.d === 'reject') list.push(o.old); }
    });
    const s = build(list);
    return { ...s, id: c.id, num: s.num || c.num, kind: c.kind };
  };
  const out = [];
  if (kind === 'reopener') {
    // the current agreement, with the reopened articles replaced and new ones placed after the one before them in the file
    for (const c of cur.secs) { const a = byKey.get(artKey(c)); const s = a ? make(a) : c; if (s) out.push(s); }
    inc.secs.forEach((s, i) => {
      const a = byKey.get(artKey(s)); if (!a || a.status !== 'new') return;
      const x = make(a); if (!x) return;
      let at = out.length;
      for (let j = i - 1; j >= 0; j--) { const p = out.findIndex(o => artKey(o) === artKey(inc.secs[j])); if (p >= 0) { at = p + 1; break; } }
      out.splice(at, 0, x);
    });
    return out;
  }
  // a full agreement: the file's order, with articles it left out kept where they were if that was an import gap
  for (const s of inc.secs) { const a = byKey.get(artKey(s)); if (!a) continue; const x = make(a); if (x) out.push(x); }
  cur.secs.forEach((c, i) => {
    const a = byKey.get(artKey(c)); if (!a || a.status !== 'removed') return;
    const x = make(a); if (!x) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) { const p = out.findIndex(o => o.id === cur.secs[j].id); if (p >= 0) { at = p + 1; break; } }
    out.splice(at, 0, x);
  });
  return out;
}

function mount(app, H) {
  const { wrap, need, fail, str, isDate, audit, ctxDoc } = H;
  const { makeCtx, can } = require('./access');
  const agr = async (req, id, correct = true) => {
    const { doc, acc } = await ctxDoc(req, id);
    if (doc.type !== 'agreement') fail(404, 'That isn’t an agreement.');
    if (correct && !acc.correct) fail(403, 'Only people with Correct reference documents can do that.');
    return { doc, acc };
  };
  // compared with the newest version, even one that hasn't taken effect yet
  const current = async doc => J((await db('doc_versions').where({ doc_id: doc.id, version: doc.latest_version || doc.published_version }).first() || {}).content, { secs: [] });
  const open = doc => db('agr_loads').where({ doc_id: doc.id }).whereIn('state', ['reviewing', 'confirming']).first();
  const correctors = async doc => {
    const ids = new Set((await db('users').where({ is_admin: true, active: true }).select('id')).map(u => u.id));
    (await N.deptMembers(doc.dept_id, 'correct')).forEach(id => ids.add(id));
    return [...ids];
  };
  const rd = row => ({ ...row, reopened: J(row.reopened, []), cmp: J(row.cmp, { arts: [], outside: [] }), incoming: J(row.incoming, { secs: [] }), decisions: J(row.decisions, {}), log: J(row.log, []) });
  const undecided = (L, cmp) => view(cmp).flatMap(a => a.diffs).filter(d => !L.decisions[d.key]);
  function summary(L, cmp) {
    const ch = cmp.arts.filter(a => (a.status === 'changed' || a.status === 'new') && a.ops.some((o, i) => o.op !== 'same' && (L.decisions[`${a.key}#${i}`] || {}).d !== 'reject'));
    const rm = cmp.arts.filter(a => a.status === 'removed' && (L.decisions[`${a.key}#0`] || {}).d === 'accept');
    const names = ch.map(a => a.name.replace(/^Article /, '')), list = n => (n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}` : n[0]);
    const what = ch.length ? `${ch.length > 1 ? 'Articles' : 'Article'} ${list(names)} changed`.replace('Articles Appendix', 'Appendix') : 'No articles changed';
    return { changed: ch, removed: rm, text: `${what}${rm.length ? `; ${list(rm.map(a => a.name))} removed` : ''}` };
  }
  const out = (L, acc, req) => ({ id: L.id, kind: L.kind, name: L.name, signed_on: L.signed_on, effective_on: L.effective_on, term_start: L.term_start, term_end: L.term_end,
    reopened: L.reopened.filter(r => !r.brought).map(r => r.label), brought: L.reopened.filter(r => r.brought).map(r => r.label), second_check: !!L.second_check, state: L.state, state_note: L.state_note, created_by: L.created_name, created_at: L.created_at,
    finished_by: L.finished_name, signed_file: L.signed_file, articles: view(L.cmp), outside: L.cmp.outside, same: L.cmp.arts.filter(a => a.status === 'same').length,
    decisions: L.decisions, log: L.log.slice(-200), can_confirm: L.state === 'confirming' && acc.correct && L.finished_by !== req.user.id });

  // Load a new signed version: the file's articles are matched and compared; nothing changes yet.
  app.post('/api/agreements/:id/loads', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    if (await open(doc)) fail(409, 'A new version is already being reviewed. Finish or cancel it first.');
    const b = req.body || {}, kind = b.kind === 'reopener' ? 'reopener' : 'full';
    const name = str(b.name, 120); if (!name) fail(400, 'Name this version, for example “2026 reopener”.');
    for (const k of ['signed_on', 'effective_on', 'term_start', 'term_end']) if (b[k] && !isDate(b[k])) fail(400, 'Dates are written like 2026-07-01.');
    if (!b.content || !Array.isArray(b.content.secs) || !b.content.secs.length) fail(400, 'Nothing came through from the file.');
    let reopened = [];
    try { reopened = kind === 'reopener' ? parseReopened(b.reopened) : []; } catch (e) { fail(400, e.message); }
    if (kind === 'reopener' && !reopened.length) fail(400, 'List the articles or numbered parts that were reopened.');
    if (b.signed_file) { const f = await db('files').where({ id: String(b.signed_file), doc_id: doc.id }).first(); if (!f || f.mime !== 'application/pdf') fail(400, 'Attach the new signed agreement as a PDF.'); }
    const inc = { secs: b.content.secs };
    // the file's articles get ids of their own, and their numbers worked out the way an agreement's are
    const { numbered } = require('./agreements');
    const incoming = numbered({ meta: {}, refs: [], secs: inc.secs });
    let cmp;
    try { cmp = compare(await current(doc), incoming, kind, reopened); } catch (e) { fail(e.status || 400, e.message); }
    const [id] = (await db('agr_loads').insert({ doc_id: doc.id, kind, name, signed_on: b.signed_on || null, effective_on: b.effective_on || b.signed_on || null, term_start: b.term_start || null, term_end: b.term_end || null,
      reopened: JSON.stringify(reopened), source: ['electronic', 'scan', 'json', 'pdf'].includes(b.source) ? b.source : 'electronic', incoming: JSON.stringify(incoming), cmp: JSON.stringify(cmp), decisions: '{}', log: '[]',
      second_check: !!b.second_check, signed_file: b.signed_file || null, state: 'reviewing', created_by: req.user.id, created_name: req.user.name, created_at: now() })).map(r => r.id ?? r);
    await audit(req, doc.dept_id, 'agreement.load', `doc:${doc.id}`, { load: id, kind, name, reopened: reopened.map(r => r.label), differences: view(cmp).reduce((n, a) => n + a.diffs.length, 0) });
    res.json({ id });
  }));
  app.get('/api/agreements/:id/loads/current', wrap(async (req, res) => {
    const { doc, acc } = await agr(req, req.params.id, false);
    const row = await open(doc);
    res.json(row && acc.correct ? out(rd(row), acc, req) : null);
  }));
  // Decide one difference, every difference in an article, or every one still open.
  app.post('/api/agreements/:id/loads/:lid/decide', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || row.state !== 'reviewing') fail(409, 'This version isn’t being reviewed any more.');
    const L = rd(row), V = view(L.cmp), all = V.flatMap(a => a.diffs), b = req.body || {}, at = now();
    const d = b.d;
    if (!['accept', 'edit', 'reject', 'undo'].includes(d)) fail(400, 'Accept, change, reject or undo.');
    let keys;
    if (b.key) { if (!all.some(x => x.key === b.key)) fail(404, 'That difference isn’t in this version.'); keys = [b.key]; }
    else if (b.article) { const a = V.find(x => x.key === b.article); if (!a) fail(404, 'That article isn’t in this version.'); keys = a.diffs.map(x => x.key).filter(k => !L.decisions[k]); }
    else if (b.remaining) keys = all.map(x => x.key).filter(k => !L.decisions[k]);
    else fail(400, 'Which difference?');
    if (d === 'edit' && (keys.length !== 1 || typeof b.text !== 'string')) fail(400, 'Change one difference at a time, with its wording.');
    if ((b.article || b.remaining) && d !== 'accept') fail(400, 'Only “Accept all” works on many at once.');
    for (const k of keys) {
      const x = all.find(y => y.key === k);
      if (d === 'edit' && (x.op === 'newart' || x.op === 'delart' || x.op === 'removed')) fail(400, 'Only changed or added wording can be changed before accepting.');
      if (d === 'undo') delete L.decisions[k];
      else L.decisions[k] = { d, text: d === 'edit' ? String(b.text).slice(0, 20000) : undefined, by: req.user.name, at };
    }
    const what = b.remaining ? `Accepted all remaining (${keys.length})` : b.article ? `Accepted all in ${(V.find(x => x.key === b.article) || {}).name} (${keys.length})` : null;
    L.log.push({ what: what || `${d === 'accept' ? 'Accepted' : d === 'edit' ? 'Changed, then accepted' : d === 'reject' ? 'Rejected (import error)' : 'Undid the decision on'} ${keys[0]}`, keys: keys.length, by: req.user.name, at });
    await db('agr_loads').where({ id: row.id }).update({ decisions: JSON.stringify(L.decisions), log: JSON.stringify(L.log) });
    if (what) await audit(req, doc.dept_id, 'agreement.load_decide', `doc:${doc.id}`, { load: row.id, what });
    res.json({ ok: true, left: undecided(L, L.cmp).length });
  }));
  // A reopener: bring an article that differs outside the reopened ones into this version, on purpose.
  app.post('/api/agreements/:id/loads/:lid/bring', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || row.state !== 'reviewing' || row.kind !== 'reopener') fail(409, 'Only a reopener being reviewed can take another article.');
    const L = rd(row), k = String(req.body.key || '');
    if (!L.cmp.outside.some(o => o.key === k)) fail(404, 'That article isn’t in the ignored list.');
    const label = k.startsWith('A:') ? `Appendix ${k.slice(2)}` : k.slice(2);
    const nice = k.startsWith('A:') ? label : `Article ${label}`;
    L.reopened = L.reopened.filter(r => r.art !== k).concat({ art: k, part: null, label: nice, brought: true });
    const cmp = compare(await current(doc), L.incoming, 'reopener', L.reopened);
    L.log.push({ what: `Brought ${nice} into this version on purpose`, by: req.user.name, at: now() });
    await db('agr_loads').where({ id: row.id }).update({ reopened: JSON.stringify(L.reopened), cmp: JSON.stringify(cmp), log: JSON.stringify(L.log) });
    await audit(req, doc.dept_id, 'agreement.load_bring', `doc:${doc.id}`, { load: row.id, article: label });
    res.json({ ok: true });
  }));

  async function goLive(req, doc, L) {
    const cur = await current(doc), secs = apply(cur, L.incoming, L.cmp, L.decisions, L.kind), S = summary(L, L.cmp);
    const content = { ...cur, secs };
    const last = await db('doc_versions').where({ doc_id: doc.id }).orderBy('version', 'desc').first();
    const version = last.version + 1, at = now();
    const re = L.reopened.filter(r => !r.brought).map(r => r.label), br = L.reopened.filter(r => r.brought).map(r => r.label);
    const what = L.kind === 'reopener' ? `${L.name}: reopened ${re.join(', ')}${br.length ? `; ${br.join(', ')} brought in on purpose` : ''}` : `${L.name}: the full agreement`;
    await db.transaction(async trx => {
      if (doc.agr_signed_file && !last.signed_file) await trx('doc_versions').where({ id: last.id }).update({ signed_file: doc.agr_signed_file });
      await trx('doc_versions').insert({ doc_id: doc.id, version, content: JSON.stringify(content), title: L.name, note: `${what}. ${S.text}.${L.signed_on ? ` Signed ${L.signed_on}.` : ''}`,
        published_by: L.created_by, published_at: at, effective_on: L.effective_on || null, edition: last.edition || 1, change_no: (last.change_no || 0) + 1, changed: S.changed.length + S.removed.length,
        signed_file: L.signed_file || null });
      const up = { published_version: version, draft: JSON.stringify(content), updated_at: at };
      if (L.signed_file) up.agr_signed_file = L.signed_file;
      if (L.signed_on) up.agr_signed_on = L.signed_on;
      if (L.term_start) up.agr_term_start = L.term_start;
      if (L.term_end) up.agr_term_end = L.term_end;
      await trx('docs').where({ id: doc.id }).update(up);
      // only the changed articles need proofreading again
      for (const a of S.changed) { const sid = a.sec_id || (secs.find(s => artKey(s) === a.key) || {}).id; if (!sid) continue;
        await trx('agr_articles').where({ doc_id: doc.id, sec_id: sid }).update({ proofread_by: null, proofread_name: null, proofread_at: null });
        await trx('agr_confirms').where({ doc_id: doc.id, sec_id: sid }).del(); }
      await trx('agr_loads').where({ id: L.id }).update({ state: 'done', done_at: at, version });
    });
    await audit(req, doc.dept_id, 'agreement.version', `doc:${doc.id}`, { load: L.id, version, name: L.name, kind: L.kind, summary: S.text, confirmed_by: L.second_check ? req.user.name : undefined });
    return { version, summary: S.text };
  }
  // Finish: every difference decided. With a second check it waits for someone else; otherwise it goes live.
  app.post('/api/agreements/:id/loads/:lid/finish', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || row.state !== 'reviewing') fail(409, 'This version isn’t being reviewed any more.');
    const L = rd(row), left = undecided(L, L.cmp);
    if (left.length) fail(409, `${left.length} difference${left.length > 1 ? 's are' : ' is'} still to decide.`);
    if (L.second_check) {
      await db('agr_loads').where({ id: row.id }).update({ state: 'confirming', finished_by: req.user.id, finished_name: req.user.name, state_note: null });
      await audit(req, doc.dept_id, 'agreement.load_finish', `doc:${doc.id}`, { load: row.id, second_check: true });
      await N.notify((await correctors(doc)).filter(id => id !== req.user.id), { cat: 'drafts', kind: 'agreement.load', actor: req.user.id, doc_id: doc.id, link: `#doc-${doc.id}-load`,
        title: `${req.user.name} reviewed the differences in “${L.name}” of “${doc.title}”: please confirm them before it goes live` });
      return res.json({ ok: true, waiting: true });
    }
    await db('agr_loads').where({ id: row.id }).update({ finished_by: req.user.id, finished_name: req.user.name });
    res.json({ ok: true, ...(await goLive(req, doc, { ...L, finished_by: req.user.id })) });
  }));
  // The second check: someone else goes over the decisions and confirms, or sends them back.
  app.post('/api/agreements/:id/loads/:lid/confirm', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || row.state !== 'confirming') fail(409, 'Nothing is waiting for confirmation.');
    if (row.finished_by === req.user.id) fail(403, 'Someone else has to confirm the decisions you made.');
    const L = rd(row);
    L.log.push({ what: 'Confirmed the decisions', by: req.user.name, at: now() });
    await db('agr_loads').where({ id: row.id }).update({ log: JSON.stringify(L.log), confirmed_by: req.user.id });
    res.json({ ok: true, ...(await goLive(req, doc, L)) });
  }));
  app.post('/api/agreements/:id/loads/:lid/send-back', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || row.state !== 'confirming') fail(409, 'Nothing is waiting for confirmation.');
    if (row.finished_by === req.user.id) fail(403, 'Someone else has to check the decisions you made.');
    const note = str(req.body.note, 2000); if (!note) fail(400, 'Say what needs another look.');
    const L = rd(row); L.log.push({ what: `Sent back: ${note}`, by: req.user.name, at: now() });
    await db('agr_loads').where({ id: row.id }).update({ state: 'reviewing', state_note: note, log: JSON.stringify(L.log) });
    await audit(req, doc.dept_id, 'agreement.load_return', `doc:${doc.id}`, { load: row.id, note });
    await N.notify([row.finished_by], { cat: 'drafts', kind: 'agreement.load', actor: req.user.id, doc_id: doc.id, link: `#doc-${doc.id}-load`, title: `${req.user.name} sent the differences in “${row.name}” of “${doc.title}” back for another look`, body: note });
    res.json({ ok: true });
  }));
  app.post('/api/agreements/:id/loads/:lid/cancel', wrap(async (req, res) => {
    const { doc } = await agr(req, req.params.id);
    const row = await db('agr_loads').where({ id: Number(req.params.lid), doc_id: doc.id }).first();
    if (!row || !['reviewing', 'confirming'].includes(row.state)) fail(409, 'Nothing to cancel.');
    await db('agr_loads').where({ id: row.id }).update({ state: 'cancelled', done_at: now() });
    await audit(req, doc.dept_id, 'agreement.load_cancel', `doc:${doc.id}`, { load: row.id, name: row.name });
    res.json({ ok: true });
  }));
}
module.exports = { mount, compare, apply, units, diffUnits, parseReopened, view, artKey };
