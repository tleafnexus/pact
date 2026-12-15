'use strict';
// Change drafts (RM-10): a change draft updates a few subsections of a document on its own.
// It stores only those subsections (the "overlay") and where any new ones go; the rest of the
// document always comes from the newest approved version, so it never goes stale.
const { sig } = require('./changes');

const clone = x => JSON.parse(JSON.stringify(x));
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };

function findSub(content, id) {
  for (const sec of (content && content.secs) || []) {
    const idx = (sec.subs || []).findIndex(u => u.id === id);
    if (idx >= 0) return { sec, idx, u: sec.subs[idx] };
  }
  return null;
}
// Where a subsection sits: its section and the subsection before it (null = first in the section).
function placeOf(content, id) {
  const f = findSub(content, id);
  return f ? { sec: f.sec.id, after: f.idx ? f.sec.subs[f.idx - 1].id : null } : null;
}
// Put a subsection after its anchor, wherever the anchor is now; else at the end of its section.
function place(content, u, p) {
  p = p || {};
  if (p.after) { const f = findSub(content, p.after); if (f) { f.sec.subs.splice(f.idx + 1, 0, u); return; } }
  const secs = content.secs || (content.secs = []);
  let sec = secs.find(s => s.id === p.sec) || secs.filter(s => !s.pre).slice(-1)[0] || secs.slice(-1)[0];
  if (!sec) { sec = { id: 's' + Date.now().toString(36), title: '', subs: [] }; secs.push(sec); }
  if (p.after === null && sec.id === p.sec) sec.subs.unshift(u); else sec.subs.push(u);
}
function parse(row) {
  return { ...row, subs: J(row.subs, []), places: J(row.places, {}), overlay: J(row.overlay, { subs: {}, refs: [] }), base_sigs: J(row.base_sigs, {}),
    reviews: J(row.reviews, {}), conflicts: J(row.conflicts, []) };
}
// The whole document as the change draft shows it: the newest version with its subsections swapped in.
function compose(latest, cd) {
  const c = clone(latest || { meta: {}, secs: [], refs: [] });
  c.refs = c.refs || [];
  for (const id of cd.subs) {
    const u = cd.overlay.subs[id];
    if (!u) continue;
    const f = findSub(c, id);
    if (f) f.sec.subs[f.idx] = clone(u);
    else place(c, clone(u), cd.places[id]);
  }
  const keys = new Set(c.refs.map(r => r.key));
  (cd.overlay.refs || []).forEach(r => { if (r && !keys.has(r.key)) { c.refs.push(clone(r)); keys.add(r.key); } });
  return c;
}
// From the whole document an editor saved, keep only the change draft's own subsections and any
// new works cited. Anything else they changed is ignored: those parts are read-only here.
function extract(submitted, cd, latest) {
  const all = new Map();
  (submitted.secs || []).forEach(s => (s.subs || []).forEach(u => all.set(u.id, u)));
  const subs = {};
  cd.subs.forEach(id => { subs[id] = all.has(id) ? clone(all.get(id)) : cd.overlay.subs[id]; });
  const have = new Set(((latest && latest.refs) || []).map(r => r.key));
  const refs = (submitted.refs || []).filter(r => r && r.key && !have.has(r.key)).map(clone);
  return { subs, refs };
}
// A subsection's text as an approver signs it off, without approval stamps or reasons.
const same = (a, b) => !!a && !!b && sig(a) === sig(b);
const stamped = u => { const x = clone(u); delete x.note; delete x.rw; return x; };

module.exports = { clone, J, findSub, placeOf, place, parse, compose, extract, same, stamped };
