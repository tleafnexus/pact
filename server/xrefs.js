'use strict';
// RM-33 links between documents (and RM-39.7, links to articles of an agreement). A link is stored in
// the text as [#=d12:nodeid]: the document's id and the part's id, so it follows the part when it
// moves or is renumbered, the same as links inside a document. Labels come from the linked document's
// published version as it is now. A part the reader can't see shows its number only, without a link;
// a document they can't read at all shows as "another document".
const { db } = require('./db');
const { makeCtx, docAccess, visibleTo, J } = require('./access');
const { labels } = require('./changes');

const plain = t => String(t || '').replace(/\[#=?[^\]]*\]|\[@[^\]]*\]|\*\*|__|\*/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
// An agreement keeps the agreement's own numbers: Article 12, 12.3, 12.3.1, Appendix B.
function agrLabels(c) {
  const L = new Map();
  for (const s of c.secs || []) {
    const sn = s.kind === 'appendix' ? `Appendix ${s.num}` : s.num ? `Article ${s.num}` : s.title || 'Opening';
    L.set(s.id, { label: sn, text: s.title || '', sub: (s.subs[0] || {}).id, sec: true });
    for (const u of s.subs || []) {
      if (u.title) L.set(u.id, { label: u.num ? `${sn}, ${u.num}` : `${sn}, ${u.title}`, text: u.title, sub: u.id });
      let i = 0;
      for (const b of u.blocks || []) {
        i++; const bl = b.num || `${sn} ¶${i}`;
        L.set(b.id, { label: bl, text: b.text || '', sub: u.id });
        const w = (its, pre) => (its || []).forEach((it, k) => { const l = it.num || `${pre} (${k + 1})`; L.set(it.id, { label: l, text: it.text || '', sub: u.id }); w(it.items, l); });
        w(b.items, bl);
      }
    }
  }
  return L;
}

function mount(app, H) {
  const { wrap, need, fail } = H;
  // One document as this person may see it: its title, labels and which parts they can see.
  async function view(ctx, docId, cache) {
    if (cache.has(docId)) return cache.get(docId);
    let out = null;
    const doc = await db('docs').where({ id: docId }).whereNull('deleted_at').first();
    if (doc && doc.published_version) {
      const acc = docAccess(ctx, doc);
      if (acc.readPublished) {
        const r = await db('doc_versions').where({ doc_id: doc.id, version: doc.published_version }).first();
        const c = J(r && r.content, { secs: [] });
        const L = doc.type === 'agreement' ? agrLabels(c) : labels(c);
        const { hidden } = visibleTo(acc, c);
        out = { doc, L, hidden };
      }
    }
    cache.set(docId, out);
    return out;
  }
  // Labels for the links in a document being read or edited.
  app.post('/api/xrefs', wrap(async (req, res) => {
    const u = need(req), ctx = await makeCtx(u), cache = new Map();
    const refs = (Array.isArray(req.body.refs) ? req.body.refs : []).slice(0, 300);
    const out = [];
    for (const r of refs) {
      const id = Number(r.doc), node = String(r.node || '');
      if (!id || !/^[\w-]{1,40}$/.test(node)) continue;
      const v = await view(ctx, id, cache);
      if (!v) { out.push({ doc: id, node, ok: false, title: '', label: '', none: true }); continue; }
      const l = v.L.get(node);
      if (!l) { out.push({ doc: id, node, ok: false, title: v.doc.title, label: '', gone: true }); continue; }
      out.push({ doc: id, node, title: v.doc.title, type: v.doc.type, label: l.label, ok: !v.hidden.has(node) && !v.hidden.has(l.sub), link: `#doc-${id}-at-${l.sec ? l.sub : node}` });
    }
    res.json(out);
  }));
  // The parts of a document to pick from when adding a link (only those this person can see).
  app.get('/api/docs/:id/parts', wrap(async (req, res) => {
    const u = need(req), ctx = await makeCtx(u);
    const v = await view(ctx, Number(req.params.id), new Map());
    if (!v) fail(404, 'You can’t link to that document: it isn’t published, or you can’t read it.');
    res.json({ id: v.doc.id, title: v.doc.title, type: v.doc.type, parts: [...v.L.entries()].filter(([id, l]) => !v.hidden.has(id) && !v.hidden.has(l.sub)).map(([id, l]) => ({ id, label: l.label, text: plain(l.text).slice(0, 90) })) });
  }));
}
module.exports = { mount, agrLabels };
