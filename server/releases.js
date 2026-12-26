'use strict';
// RM-31 Release copies with redaction: a copy of a version for release (a public records request, or
// another agency with a need to know), with chosen parts withheld.
//  - 31.1 redaction profiles per document ("Public", "Partner agency"), each with pre-selected parts
//    to withhold. Parts are kept by their ids, so they follow moves and renumbering and carry over
//    to new versions; parts added after the profile was saved start unselected and are pointed out.
//  - 31.2 department-only parts are always pre-selected; a document for its department only comes
//    out fully withheld unless parts are unticked on purpose.
//  - 31.3 at release time: a profile (or none), then add or remove parts in the preview; save back
//    to the profile if wanted. A version, or the version in effect on a date.
//  - 31.4 a withheld part is removed, not covered: its text never reaches the PDF. A "Withheld" line
//    takes its place, numbering kept, with an optional reason from the site's list.
//  - 31.5 every release is recorded (who, when, version, profile, exactly which parts and why, an
//    optional request number and recipient), with the released PDF kept so it can be produced again.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, DATA_DIR } = require('./db');
const A = require('./access');

const now = () => new Date().toISOString();
const J = (s, d) => { try { return typeof s === 'string' ? JSON.parse(s) : (s == null ? d : s); } catch (e) { return d; } };
const REL_DIR = path.join(DATA_DIR, 'releases');
const ROMAN = n => { let r = '', x = n; for (const [v, s] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) while (x >= v) { r += s; x -= v; } return r; };
const alpha = n => { let s = ''; while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); } return s; };
const marker = (d, i) => { const k = d % 3; return k === 0 ? alpha(i + 1).toUpperCase() : k === 1 ? String(i + 1) : alpha(i + 1); };

// Every part of a version, in order, with the label a reader sees: Section II, 2.3, 2.3.4, 2.3.4 B.1
function outline(content, agreement) {
  const out = []; let sn = 0;
  (content.secs || []).forEach(s => {
    const secLab = agreement ? (s.kind === 'appendix' ? `Appendix ${s.num || ''}` : `Article ${s.num || ''}`).trim() : s.pre ? 'Preamble' : `Section ${ROMAN(++sn)}`;
    const restricted = !!s.restricted;
    out.push({ id: s.id, kind: 'sec', label: secLab, title: s.title || '', restricted });
    (s.subs || []).forEach((u, ui) => {
      const subLab = agreement ? (u.num || u.title || secLab) : s.pre ? (u.title || 'Preamble') : `${sn}.${ui + 1}`;
      out.push({ id: u.id, kind: 'sub', label: subLab, title: u.title || '', restricted: restricted || !!u.restricted, parent: s.id });
      let pn = 0;
      (u.blocks || []).forEach(b => {
        const bl = agreement ? (b.num || `${subLab} ¶`) : b.type === 'p' ? (s.pre ? `${subLab} ¶${++pn}` : `${subLab}.${++pn}`) : `${subLab} ${b.type === 'h' ? 'heading' : 'text'}`;
        out.push({ id: b.id, kind: 'block', label: bl, title: String(b.text || '').slice(0, 80), restricted: restricted || !!u.restricted, parent: u.id });
        const w = (its, d, pre, par) => (its || []).forEach((it, i) => { const l = `${pre} ${marker(d, i)}`.trim(); out.push({ id: it.id, kind: 'item', label: `${bl} ${l}`, title: String(it.text || '').slice(0, 80), restricted: restricted || !!u.restricted, parent: par }); w(it.items, d + 1, l, it.id); });
        w(b.items, 0, '', b.id);
      });
    });
  });
  return out;
}

// The release text: withheld parts are replaced by a "Withheld" line, numbering kept. Nothing of a
// withheld part survives: its text, title, notes, approver names and anything nested under it go.
function redact(content, ids, reasons = {}) {
  const W = new Set(ids), line = id => `*Withheld${reasons[id] ? ` (${String(reasons[id]).replace(/[*_\[\]]/g, '')})` : ''}*`;
  const items = its => (its || []).map(it => W.has(it.id) ? { id: it.id, text: line(it.id), items: [] } : { ...it, items: items(it.items) });
  const sub = (u, under, sid) => (under || W.has(u.id))
    ? { id: u.id, title: 'Withheld', by: '', date: '', restricted: false, withheld: true, blocks: [{ id: u.id + '-w', type: 't', text: line(under ? sid : u.id), items: [] }] }
    : { ...u, note: u.note, blocks: (u.blocks || []).map(b => W.has(b.id) ? { id: b.id, type: b.type === 'h' ? 't' : b.type, text: line(b.id), items: [] } : { ...b, items: items(b.items) }) };
  return { ...content, secs: (content.secs || []).map(s => W.has(s.id) ? { ...s, title: 'Withheld', withheld: true, restricted: false, placeholder: false, subs: (s.subs || []).map(u => sub(u, true, s.id)) } : { ...s, placeholder: false, subs: (s.subs || []).map(u => sub(u, false)) }) };
}
// Parts covered by a withheld parent are withheld with it; keep the list to the parts chosen.
function tidy(outl, ids) {
  const W = new Set(ids.filter(id => outl.some(n => n.id === id))), byId = new Map(outl.map(n => [n.id, n]));
  const covered = n => { let p = n.parent; while (p) { if (W.has(p)) return true; p = (byId.get(p) || {}).parent; } return false; };
  return [...W].filter(id => !covered(byId.get(id)));
}

function mount(app, H) {
  const { wrap, need, fail, str, audit, ctxDoc, isDate } = H;
  fs.mkdirSync(REL_DIR, { recursive: true });

  // Who releases and keeps profiles: the document's approvers, People and access, and the records
  // people (who answer records requests). The release is made as them, so parts they can't see are
  // withheld whatever is chosen.
  async function mustRelease(req) {
    const u = need(req); const { doc, acc } = await ctxDoc(req, req.params.id);
    if (doc.type === 'agreement' ? !acc.readPublished : !acc.readPublished && !acc.readDraft) fail(403, 'You can’t read this document.');
    const rc = await H.recordsCan(u);
    if (!(acc.approve || acc.people || acc.correct || rc.records || u.is_admin)) fail(403, 'Release copies are made by the document’s approvers, people with People and access, and the Records Manager and the people they name.');
    return { doc, acc };
  }
  const reasonsList = async () => { const S = await H.recordsSettings(); return Array.isArray(S.release_reasons) ? S.release_reasons : []; };
  async function versionRow(doc, v) { const r = await db('doc_versions').where({ doc_id: doc.id, version: v }).first(); if (!r) fail(404, 'There’s no such version.'); return r; }
  // The version as this person sees it (parts they can't see become placeholders), and what they can't see
  function asSeen(acc, row) {
    const c = J(row.content, { secs: [] });
    if (acc.seeRestricted && !acc.onlySubs) return { content: c, hidden: new Set() };
    return A.filterRestricted(c, acc.allowSubs, acc.onlySubs);
  }
  const profOut = p => ({ id: p.id, name: p.name, parts: J(p.parts, []), reasons: J(p.reasons, {}), known: J(p.known, []), updated_by: p.updated_name, updated_at: p.updated_at });

  // Everything the release screen needs: versions, profiles, reasons, the outline, defaults
  app.get('/api/docs/:id/release-setup', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req);
    const versions = await db('doc_versions').where({ doc_id: doc.id }).orderBy('version', 'desc').select('version', 'edition', 'change_no', 'effective_on', 'published_at', 'title');
    if (!versions.length) fail(409, 'Only a published document can be released.');
    let v = Number(req.query.version) || doc.published_version || versions[0].version;
    if (req.query.on) {
      if (!isDate(String(req.query.on))) fail(400, 'Give a date.');
      const hit = versions.filter(x => x.effective_on && x.effective_on <= req.query.on).sort((a, b) => b.version - a.version)[0];
      if (!hit) fail(404, 'No version was in effect on that date.');
      v = hit.version;
    }
    const row = await versionRow(doc, v), { content, hidden } = asSeen(acc, row);
    const full = J(row.content, { secs: [] }), outl = outline(full, doc.type === 'agreement');
    const profiles = (await db('release_profiles').where({ doc_id: doc.id }).orderBy('name')).map(profOut);
    const restricted = outl.filter(n => n.restricted && (n.kind === 'sec' || n.kind === 'sub') && !(n.kind === 'sub' && outl.find(x => x.id === n.parent && x.restricted))).map(n => n.id);
    res.json({
      version: v, versions, profiles, reasons: await reasonsList(),
      outline: outl.map(n => hidden.has(n.id) ? { ...n, title: '', unseen: true } : n),
      restricted, unseen: [...hidden].filter(id => outl.some(n => n.id === id && (n.kind === 'sub' || n.kind === 'sec'))),
      whole_dept: doc.visibility === 'department', can_profiles: !!(acc.approve || acc.people || req.user.is_admin), content,
    });
  }));

  // What the release will look like: the redacted text, to lay out in the preview
  app.post('/api/docs/:id/release-preview', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req);
    const row = await versionRow(doc, Number(req.body.version));
    const { content, hidden } = asSeen(acc, row), outl = outline(content, doc.type === 'agreement');
    const ids = tidy(outl, [...(req.body.withheld || []).map(String), ...hidden]);
    res.json({ content: redact(content, ids, req.body.reasons || {}) });
  }));

  /* ----- profiles (31.1) ----- */
  async function profileBody(req, doc) {
    const name = str(req.body.name, 80); if (!name) fail(400, 'Name the profile, for example “Public” or “Partner agency”.');
    const parts = [...new Set((Array.isArray(req.body.parts) ? req.body.parts : []).map(String))].slice(0, 5000);
    const reasons = Object.fromEntries(Object.entries(req.body.reasons || {}).filter(([k]) => parts.includes(k)).map(([k, v]) => [k, str(v, 200)]).filter(x => x[1]));
    // every part of the latest version is "known" to the profile, so parts added later are noticed
    const last = await db('doc_versions').where({ doc_id: doc.id }).orderBy('version', 'desc').first();
    const known = last ? outline(J(last.content, {}), doc.type === 'agreement').map(n => n.id) : [];
    return { name, parts: JSON.stringify(parts), reasons: JSON.stringify(reasons), known: JSON.stringify(known), updated_by: req.user.id, updated_name: req.user.name, updated_at: now() };
  }
  const mustProfiles = (req, acc) => { if (!(acc.approve || acc.people || req.user.is_admin)) fail(403, 'Redaction profiles are kept by the document’s approvers and people with People and access.'); };
  app.post('/api/docs/:id/release-profiles', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req); mustProfiles(req, acc);
    const b = await profileBody(req, doc);
    if (await db('release_profiles').where({ doc_id: doc.id, name: b.name }).first()) fail(409, 'This document already has a profile with that name.');
    const [id] = await db('release_profiles').insert({ doc_id: doc.id, ...b }); const pid = typeof id === 'object' ? id.id : id;
    await audit(req, doc.dept_id, 'release.profile_add', `doc:${doc.id}`, { title: doc.title, profile: b.name, parts: J(b.parts, []).length });
    res.json({ ok: true, id: pid });
  }));
  app.put('/api/docs/:id/release-profiles/:pid', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req); mustProfiles(req, acc);
    const p = await db('release_profiles').where({ id: Number(req.params.pid), doc_id: doc.id }).first(); if (!p) fail(404, 'There’s no such profile.');
    const b = await profileBody(req, doc);
    if (b.name !== p.name && await db('release_profiles').where({ doc_id: doc.id, name: b.name }).first()) fail(409, 'This document already has a profile with that name.');
    await db('release_profiles').where({ id: p.id }).update(b);
    await audit(req, doc.dept_id, 'release.profile_change', `doc:${doc.id}`, { title: doc.title, profile: b.name, was: p.name !== b.name ? p.name : undefined, parts: J(b.parts, []).length });
    res.json({ ok: true });
  }));
  app.delete('/api/docs/:id/release-profiles/:pid', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req); mustProfiles(req, acc);
    const p = await db('release_profiles').where({ id: Number(req.params.pid), doc_id: doc.id }).first(); if (!p) fail(404, 'There’s no such profile.');
    await db('release_profiles').where({ id: p.id }).del();
    await audit(req, doc.dept_id, 'release.profile_remove', `doc:${doc.id}`, { title: doc.title, profile: p.name });
    res.json({ ok: true });
  }));

  /* ----- making a release (31.3 to 31.5) ----- */
  app.post('/api/docs/:id/releases', wrap(async (req, res) => {
    const { doc, acc } = await mustRelease(req);
    const b = req.body || {}, row = await versionRow(doc, Number(b.version));
    const { content, hidden } = asSeen(acc, row), outl = outline(J(row.content, {}), doc.type === 'agreement');
    const reasons = Object.fromEntries(Object.entries(b.reasons || {}).map(([k, v]) => [String(k), str(v, 200)]).filter(x => x[1]));
    const chosen = tidy(outl, (Array.isArray(b.withheld) ? b.withheld : []).map(String));
    const ids = tidy(outl, [...chosen, ...hidden]);
    const profile = b.profile_id ? await db('release_profiles').where({ id: Number(b.profile_id), doc_id: doc.id }).first() : null;
    if (b.profile_id && !profile) fail(400, 'That profile isn’t on this document.');
    const on = b.on && isDate(String(b.on)) ? String(b.on) : null;
    const redacted = redact(content, ids, reasons);
    // laid out by the PDF engine from the redacted text, then saved as PDF/A and kept
    const job = H.renderJob(req.user.id, redacted);
    const label = row.edition ? `Edition ${row.edition}${row.change_no ? `, Change ${row.change_no}` : ''}` : `Version ${row.version}`;
    const title = `${doc.title} (${label}), release copy${b.request_no ? ` for ${str(b.request_no, 80)}` : ''}`;
    const raw = await H.renderPDF(req.user.id, doc.id, row.version, title, req.socket.localPort, job);
    const pdf = await H.toPDFA(raw, { title, author: require('./cfg').get('org_name') || 'PACT', subject: `Release copy of ${doc.title}${ids.length ? `, ${ids.length} part${ids.length === 1 ? '' : 's'} withheld` : ''}` });
    const stored = crypto.randomUUID() + '.pdf';
    fs.writeFileSync(path.join(REL_DIR, stored), pdf);
    const byId = new Map(outl.map(n => [n.id, n]));
    const withheld = ids.map(id => { const n = byId.get(id) || { label: id }; return { id, label: n.label, title: hidden.has(id) ? '' : n.title || '', reason: reasons[id] || (hidden.has(id) && !chosen.includes(id) ? 'Not visible to the person releasing it' : '') }; });
    const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length || null;
    const rec = { doc_id: doc.id, dept_id: doc.dept_id, version: row.version, profile_id: profile ? profile.id : null, profile_name: profile ? profile.name : null, on_date: on,
      withheld: JSON.stringify(withheld), request_no: str(b.request_no, 80) || null, recipient: str(b.recipient, 200) || null, note: str(b.note, 1000) || null,
      by_id: req.user.id, by_name: req.user.name, at: now(), stored, size: pdf.length, sha256: crypto.createHash('sha256').update(pdf).digest('hex'), pages };
    const [rid] = await db('releases').insert(rec); const id = typeof rid === 'object' ? rid.id : rid;
    // save the choices back to the profile, if asked
    if (profile && b.save_profile) {
      if (!(acc.approve || acc.people || req.user.is_admin)) fail(403, 'Only the document’s approvers and people with People and access change its profiles.');
      req.body = { name: profile.name, parts: chosen, reasons }; await db('release_profiles').where({ id: profile.id }).update(await profileBody(req, doc));
    }
    await audit(req, doc.dept_id, 'release.make', `doc:${doc.id}`, { title: doc.title, release: id, version: row.version, profile: rec.profile_name || undefined, withheld: withheld.map(w => w.label), request_no: rec.request_no || undefined, recipient: rec.recipient || undefined, sha256: rec.sha256 });
    res.json({ ok: true, id, withheld: withheld.length, pages });
  }));

  const relOut = r => ({ id: r.id, version: r.version, profile: r.profile_name, on: r.on_date, withheld: J(r.withheld, []), request_no: r.request_no, recipient: r.recipient, note: r.note, by: r.by_name, at: r.at, size: r.size, sha256: r.sha256, pages: r.pages });
  app.get('/api/docs/:id/releases', wrap(async (req, res) => {
    const { doc } = await mustRelease(req);
    res.json((await db('releases').where({ doc_id: doc.id }).orderBy('id', 'desc')).map(relOut));
  }));
  // The released PDF exactly as it went out
  app.get('/api/releases/:rid/pdf', wrap(async (req, res) => {
    need(req);
    const r = await db('releases').where({ id: Number(req.params.rid) }).first(); if (!r) fail(404, 'There’s no such release.');
    req.params.id = r.doc_id; const { doc } = await mustRelease(req);
    const f = path.join(REL_DIR, r.stored); if (!fs.existsSync(f)) fail(410, 'The released copy is no longer kept.');
    await audit(req, doc.dept_id, 'release.reopen', `doc:${doc.id}`, { title: doc.title, release: r.id });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${require('./export').safe(`${doc.title} release ${r.id}${r.request_no ? ' ' + r.request_no : ''}`)}.pdf"`);
    res.end(fs.readFileSync(f));
  }));

  // For the records package and disposal
  H.releasesOf = async docId => (await db('releases').where({ doc_id: docId }).orderBy('id')).map(r => ({ ...relOut(r), file: path.join(REL_DIR, r.stored) }));
  H.purgeReleases = async docId => { for (const r of await db('releases').where({ doc_id: docId })) fs.promises.unlink(path.join(REL_DIR, r.stored)).catch(() => {}); await db('releases').where({ doc_id: docId }).del(); await db('release_profiles').where({ doc_id: docId }).del(); };
}

module.exports = { mount, outline, redact, tidy };
