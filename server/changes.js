'use strict';
// Comparing versions: which subsections changed, and the history of a single paragraph.
const crypto = require('crypto');

// A subsection's "signature" covers everything an approver signs off on: title, text and visibility.
const sig = u => crypto.createHash('sha1').update(JSON.stringify([u.title || '', u.blocks || [], !!u.restricted])).digest('hex');

function subsOf(content) {
  const out = new Map();
  ((content && content.secs) || []).forEach(s => (s.subs || []).forEach(u => out.set(u.id, { u, sec: s })));
  return out;
}

// Changed subsections between a base version and a newer content: added, changed or removed.
function changedSubs(base, next) {
  const a = subsOf(base), b = subsOf(next), out = [];
  b.forEach(({ u }, id) => {
    const p = a.get(id);
    if (!p) out.push({ id, kind: 'added', title: u.title, sig: sig(u) });
    else if (sig(p.u) !== sig(u)) out.push({ id, kind: 'changed', title: u.title, sig: sig(u) });
  });
  a.forEach(({ u }, id) => { if (!b.has(id)) out.push({ id, kind: 'removed', title: u.title, sig: 'removed' }); });
  return out;
}

// Numbering, matching the page: Section V, 5.1, 5.1.3, 5.1.3 C.2
const alpha = n => { let s = ''; while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); } return s; };
const mark = (d, i) => { const k = d % 3; return k === 0 ? alpha(i + 1).toUpperCase() : k === 1 ? String(i + 1) : alpha(i + 1); };
function labels(content) {
  const L = new Map();
  // Preamble sections come first and are not numbered; numbering starts after them.
  let n = (Number((content.meta || {}).start) || 1) - 1;
  (content.secs || []).forEach(s => {
    if (!s.pre) n++;
    (s.subs || []).forEach((u, ui) => {
      const sl = s.pre ? (u.title || 'Preamble') : `${n}.${ui + 1}`;
      L.set(u.id, { label: sl, text: u.title || '', sub: u.id });
      let pn = 0;
      (u.blocks || []).forEach(b => {
        const bl = b.type === 'p' ? (s.pre ? `${sl} ¶${++pn}` : `${sl}.${++pn}`) : `${sl} (${b.type === 'h' ? 'heading' : 'text'})`;
        L.set(b.id, { label: bl, text: b.text || '', sub: u.id });
        const w = (its, d, pre) => (its || []).forEach((it, i) => { const m = mark(d, i), l = pre ? `${pre}.${m}` : m; L.set(it.id, { label: `${bl} ${l}`, text: it.text || '', sub: u.id }); w(it.items, d + 1, l); });
        w(b.items, 0, '');
      });
    });
  });
  return L;
}

// History of one node (subsection, paragraph or list item) across versions.
// versions: [{version, content, effective_on, published_at, published_by_name}] oldest first.
function trace(versions, nodeId) {
  const out = [];
  let prev = null;
  for (const v of versions) {
    const L = labels(v.content), cur = L.get(nodeId);
    const notes = subsOf(v.content);
    const when = v.effective_on || v.published_at.slice(0, 10);
    const note = cur && notes.get(cur.sub) ? notes.get(cur.sub).u.note || '' : '';
    if (cur && !prev) out.push({ version: v.version, date: when, by: v.by, change: out.length ? 'restored' : 'added', label: cur.label, text: cur.text, note });
    else if (!cur && prev) out.push({ version: v.version, date: when, by: v.by, change: 'removed', label: prev.label, text: '', note: '' });
    else if (cur && prev && cur.text !== prev.text) out.push({ version: v.version, date: when, by: v.by, change: 'revised', label: cur.label, was: prev.text, text: cur.text, note });
    else if (cur && prev && cur.label !== prev.label) out.push({ version: v.version, date: when, by: v.by, change: 'renumbered', label: cur.label, was: prev.label, text: cur.text, note });
    prev = cur || null;
  }
  return out;
}

module.exports = { sig, changedSubs, labels, trace };
