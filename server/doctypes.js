'use strict';
// RM-34 document types and templates. A type (SOP, Policy, Training guide and so on) names what a
// document is and can carry a starting template: the sections and subsections a new document of that
// type starts with, and for policies the policy header block (policy number, effective, revision and
// review dates, approved by). County-wide types are kept by site admins; a department's admins can add
// its own. Types in use are retired, not deleted, so documents keep their type.
const { db } = require('./db');
const { J } = require('./access');

const now = () => new Date().toISOString();
const MAX_SECS = 40, MAX_SUBS = 60;

// A template as it's stored: { policy, secs: [{ title, subs: [title, …] }] }.
function cleanTemplate(t) {
  if (!t || typeof t !== 'object') return null;
  const s = x => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, 200);
  const secs = (Array.isArray(t.secs) ? t.secs : []).slice(0, MAX_SECS).map(x => ({ title: s(x && x.title), subs: (Array.isArray(x && x.subs) ? x.subs : []).slice(0, MAX_SUBS).map(s).filter(Boolean) })).filter(x => x.title);
  if (!secs.length && !t.policy) return null;
  return { policy: !!t.policy, secs };
}
const out = r => ({ id: r.id, key: r.key, dept_id: r.dept_id, name: r.name, visibility: r.visibility, retired: !!r.retired, builtin: !!r.builtin, template: J(r.template, null) });

function mount(app, H) {
  const { wrap, need, fail, str, audit, mustAdmin } = H;

  // The type a document in this department may use (county-wide, or the department's own), or null.
  H.docType = async (key, deptId) => {
    if (key === 'agreement') return null; // agreements come in through the Agreements page (RM-39)
    const r = await db('doc_types').where({ key: String(key || ''), retired: false }).first();
    return r && (r.dept_id == null || r.dept_id === Number(deptId)) ? r : null;
  };
  // Every type, for labels (retired ones included, so old documents keep their name).
  H.docTypes = async () => (await db('doc_types').orderBy('dept_id').orderBy('id')).map(out);

  async function mayManage(req, deptId) {
    need(req);
    if (deptId == null) { if (!req.user.is_admin) fail(403, 'Only site admins can change county-wide document types.'); }
    else await mustAdmin(req, deptId);
  }

  app.get('/api/doc-types', wrap(async (req, res) => {
    need(req);
    const did = Number(req.query.dept) || null;
    const rows = await db('doc_types').where(q => { q.whereNull('dept_id'); if (did) q.orWhere({ dept_id: did }); }).orderBy('dept_id').orderBy('id');
    res.json(rows.filter(r => r.key !== 'agreement' && (req.query.all || !r.retired)).map(out));
  }));

  app.post('/api/doc-types', wrap(async (req, res) => {
    const b = req.body || {};
    const deptId = b.dept_id ? Number(b.dept_id) : null;
    await mayManage(req, deptId);
    const name = str(b.name, 80);
    if (!name) fail(400, 'Give the type a name.');
    const clash = await db('doc_types').where({ retired: false }).whereRaw('lower(name) = ?', [name.toLowerCase()]).where(q => { q.whereNull('dept_id'); if (deptId) q.orWhere({ dept_id: deptId }); }).first();
    if (clash) fail(409, `There’s already a type called “${clash.name}”${clash.dept_id ? ' in this department' : ' for the whole county'}.`);
    const tpl = cleanTemplate(b.template);
    const [id] = await db('doc_types').insert({ key: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, dept_id: deptId, name, template: tpl ? JSON.stringify(tpl) : null,
      visibility: b.visibility === 'department' ? 'department' : 'all', retired: false, builtin: false, created_at: now() });
    await audit(req, deptId, 'doctype.add', `doctype:${id}`, { name, county: !deptId });
    res.json({ ok: true, id });
  }));

  app.put('/api/doc-types/:id', wrap(async (req, res) => {
    const r = await db('doc_types').where({ id: Number(req.params.id) }).first();
    if (!r) fail(404, 'That type is gone.');
    await mayManage(req, r.dept_id);
    const b = req.body || {}, up = {};
    if (b.name !== undefined) { up.name = str(b.name, 80); if (!up.name) fail(400, 'Give the type a name.'); }
    if (b.template !== undefined) { const t = cleanTemplate(b.template); up.template = t ? JSON.stringify(t) : null; }
    if (b.visibility !== undefined) up.visibility = b.visibility === 'department' ? 'department' : 'all';
    if (b.retired !== undefined) {
      if (b.retired && r.key === 'sop') fail(400, 'SOP is the type every department falls back on; it can’t be retired.');
      up.retired = !!b.retired;
    }
    await db('doc_types').where({ id: r.id }).update(up);
    await audit(req, r.dept_id, up.retired !== undefined && up.retired !== !!r.retired ? (up.retired ? 'doctype.retire' : 'doctype.restore') : 'doctype.edit', `doctype:${r.id}`, { name: up.name || r.name });
    res.json({ ok: true });
  }));
}

module.exports = { mount, cleanTemplate };
