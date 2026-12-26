'use strict';
// RM-49.3 first-run setup and RM-49.4 starter packs.
//  - A new install's first site admin is walked through the organization's name and logo, colors,
//    departments, unions (optional), retention rules (or "later") and registration. Until it's
//    finished, site admins see a "Finish setting up PACT" link; Needs attention reminds until there's
//    at least one retention rule (unless records settings say PACT keeps the records itself).
//  - A starter pack is one JSON file holding any of: organization name, logo, theme, header defaults,
//    unions, retention rules (with the document types they apply to), document types, records
//    settings and the help contact. Importing shows what would change first, then adds what's new;
//    it never deletes or renames anything already on the site. Exporting writes the site's own setup
//    the same way, so one site can start another. See docs/starter-packs.md.
const { db } = require('./db');
const cfg = require('./cfg');
const N = require('./notify');
const theme = require('./theme');

const FORMAT = 'pact-starter-pack';
const now = () => new Date().toISOString();
const J = (s, d) => { try { return typeof s === 'string' ? JSON.parse(s) : (s == null ? d : s); } catch (e) { return d; } };

function mount(app, H) {
  const { wrap, need, fail, audit } = H;
  const siteAdmin = req => { need(req); if (!req.user.is_admin) fail(403, 'Only site admins can do this.'); };

  /* ----- first run ----- */
  H.firstRunPending = async () => { const v = await N.getSetting('first_run'); return !!(v && !v.done); };
  app.post('/api/admin/first-run/done', wrap(async (req, res) => {
    siteAdmin(req);
    await N.putSetting('first_run', { done: true, at: now(), by: req.user.name });
    await audit(req, null, 'site.first_run_done', 'first-run setup');
    res.json({ ok: true });
  }));
  // what the setup page shows as done or not yet
  app.get('/api/admin/first-run', wrap(async (req, res) => {
    siteAdmin(req);
    await cfg.ready();
    const th = await N.getSetting('themes'), S = await H.recordsSettings();
    res.json({
      pending: await H.firstRunPending(), org_name: cfg.get('org_name'), logo: !!(await db('settings').where({ key: 'county_logo' }).whereNotNull('value').first()),
      theme: th && th.active ? th.active : theme.DEFAULT,
      depts: (await db('departments').whereNull('retired_at').where(q => q.where({ practice: false }).orWhereNull('practice')).select('code', 'name')),
      unions: Number((await db('unions').where({ retired: false }).count({ n: '*' }))[0].n),
      rules: Number((await db('retention_rules').where({ retired: false }).count({ n: '*' }))[0].n), kept: !!S.keep_in_pact,
      registered: H.registration ? await H.registration.summary() : null,
    });
  }));

  /* ----- Needs attention: no retention rules yet ----- */
  const baseAtt = H.attentionFor;
  if (baseAtt) H.attentionFor = async u => {
    const items = await baseAtt(u);
    if (u.is_admin || (await H.canRecordsUser(u))) {
      const S = await H.recordsSettings();
      const n = Number((await db('retention_rules').where({ retired: false }).count({ n: '*' }))[0].n);
      if (!n && !S.keep_in_pact) items.push({ kind: 'records-rules', dept: null, count: 1, text: 'There are no retention rules yet. Add your state’s schedule (or import a starter pack) so published documents follow it.', link: '#admin/records/retention' });
    }
    return items;
  };

  /* ----- starter packs ----- */
  const RULE_KEYS = ['name', 'ref', 'permanent', 'years', 'trigger', 'action', 'after_years', 'note'];
  const RECORDS_KEYS = ['leads', 'package_months', 'legal_required', 'legal_label', 'release_reasons', 'include_data'];

  async function exportPack() {
    await cfg.ready();
    const th = (await N.getSetting('themes')) || {}, active = th.active || theme.DEFAULT;
    const t = (Array.isArray(th.custom) ? th.custom : []).find(x => x.id === active) || theme.PT.BUILTIN.find(x => x.id === active);
    const rules = await db('retention_rules').where({ retired: false }).orderBy('id');
    const types = await db('doc_types').whereNull('dept_id').where({ retired: false }).orderBy('id');
    const S = await H.recordsSettings(), logo = await db('settings').where({ key: 'county_logo' }).first();
    return {
      format: FORMAT, format_version: 1, name: `${cfg.get('org_name') || 'PACT'} setup`, exported_at: now(),
      org_name: cfg.get('org_name'), help_contact: cfg.get('help_contact'),
      logo: logo && logo.value ? logo.value : undefined,
      theme: t ? { name: t.name, base: t.base, over: t.over } : undefined,
      header_default: (await N.getSetting('header_default')) || {},
      unions: (await db('unions').where({ retired: false }).orderBy('name')).map(u => ({ name: u.name, code: u.code || '' })),
      retention_rules: rules.map(r => ({ ...Object.fromEntries(RULE_KEYS.map(k => [k, r[k]])), permanent: !!r.permanent,
        doc_types: types.filter(x => x.retention_rule_id === r.id).map(x => x.key), memos: S.memo_rule_id === r.id })),
      doc_types: types.filter(x => !x.builtin).map(x => ({ key: x.key, name: x.name, visibility: x.visibility, template: J(x.template, null) })),
      records: Object.fromEntries(RECORDS_KEYS.map(k => [k, S[k]])),
    };
  }
  app.get('/api/admin/starter-pack', wrap(async (req, res) => {
    siteAdmin(req);
    const p = await exportPack();
    await audit(req, null, 'site.pack_export', p.name);
    res.setHeader('Content-Disposition', `attachment; filename="${String(p.name).replace(/[^\w .-]+/g, ' ').trim() || 'PACT setup'}.json"`);
    res.json(p);
  }));

  // What a pack would do here: a list of plain-language changes, and the work to do them
  async function plan(p) {
    if (!p || typeof p !== 'object' || p.format !== FORMAT) fail(400, 'This isn’t a PACT starter pack (its “format” should be “pact-starter-pack”).');
    if (Number(p.format_version) !== 1) fail(400, 'This starter pack was made by a newer PACT. Update PACT, then try again.');
    await cfg.ready();
    const out = [], work = [];
    const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    if (p.org_name !== undefined && str(p.org_name, 120) !== cfg.get('org_name')) { const v = str(p.org_name, 120); out.push(`Organization name: “${v}”`); work.push(async () => cfg.save({ org_name: v || null })); }
    if (p.help_contact !== undefined && str(p.help_contact, 300) !== cfg.get('help_contact')) { const v = str(p.help_contact, 300); out.push(`Help contact: “${v}”`); work.push(async () => cfg.save({ help_contact: v || null })); }
    if (p.logo) {
      if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(p.logo) || p.logo.length > 2.2e6) fail(400, 'The starter pack’s logo isn’t a PNG, JPEG or WebP picture (or it’s over 1.5 MB).');
      out.push('Organization logo');
      work.push(async () => { const row = { key: 'county_logo', value: p.logo, updated_at: now() }; if (await db('settings').where({ key: 'county_logo' }).first()) await db('settings').where({ key: 'county_logo' }).update(row); else await db('settings').insert(row); });
    }
    if (p.theme) {
      const t = theme.PT.clean(p.theme); if (!t) fail(400, 'The starter pack’s theme needs six colors, each written like #1d4f7a.');
      const bad = theme.PT.check(theme.PT.resolve(t)); if (bad.length) fail(400, `People couldn’t read the starter pack’s theme (${bad.length} color pair${bad.length === 1 ? '' : 's'} below WCAG AA).`);
      out.push(`Color theme “${t.name}”, used by everyone`);
      work.push(async () => {
        const v = (await N.getSetting('themes')) || {}; v.custom = Array.isArray(v.custom) ? v.custom : [];
        const same = v.custom.find(x => x.name === t.name);
        const id = same ? same.id : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        if (same) Object.assign(same, t, { updated_at: now() }); else v.custom.push({ id, ...t, updated_at: now(), by: 'starter pack' });
        v.active = id; await N.putSetting('themes', v);
      });
    }
    if (p.header_default && typeof p.header_default === 'object' && Object.keys(p.header_default).length) {
      out.push('Default header for every department that hasn’t set its own');
      work.push(async () => { const prev = (await N.getSetting('header_default')) || {}; await N.putSetting('header_default', H.pickHeaderDefault ? H.pickHeaderDefault({ ...prev, ...p.header_default }) : { ...prev, ...p.header_default }); });
    }
    if (Array.isArray(p.unions)) {
      const have = await db('unions').select('name');
      const add = p.unions.map(u => ({ name: str(u && u.name, 120), code: str(u && u.code, 30) })).filter((u, i, all) => u.name && !have.some(h => h.name.toLowerCase() === u.name.toLowerCase()) && all.findIndex(x => x.name.toLowerCase() === u.name.toLowerCase()) === i);
      if (add.length) { out.push(`${add.length} union${add.length === 1 ? '' : 's'}: ${add.map(u => u.code ? `${u.name} (${u.code})` : u.name).join(', ')}`); work.push(async () => db('unions').insert(add.map(u => ({ ...u, retired: false, created_at: now() })))); }
    }
    if (Array.isArray(p.doc_types)) {
      const have = await db('doc_types').whereNull('dept_id').select('key', 'name');
      const add = p.doc_types.map(t => ({ key: str(t && t.key, 30).toLowerCase().replace(/[^a-z0-9_-]/g, ''), name: str(t && t.name, 60), visibility: t && t.visibility === 'department' ? 'department' : 'all', template: t && t.template ? JSON.stringify(t.template).slice(0, 200000) : null }))
        .filter((t, i, all) => t.key && t.name && !have.some(h => h.key === t.key || h.name.toLowerCase() === t.name.toLowerCase()) && all.findIndex(x => x.key === t.key) === i);
      if (add.length) { out.push(`${add.length} document type${add.length === 1 ? '' : 's'}: ${add.map(t => t.name).join(', ')}`); work.push(async () => db('doc_types').insert(add.map(t => ({ ...t, dept_id: null, retired: false, builtin: false, created_at: now() })))); }
    }
    if (Array.isArray(p.retention_rules)) {
      const have = await db('retention_rules').select('name');
      for (const r of p.retention_rules) {
        const name = str(r && r.name, 120); if (!name || have.some(h => h.name.toLowerCase() === name.toLowerCase())) continue;
        have.push({ name });
        if (!['created', 'obsolete', 'archived', 'term_end'].includes(r.trigger) || !['transfer', 'destroy'].includes(r.action)) fail(400, `The rule “${name}” needs a trigger (created, obsolete, archived or term_end) and an action (transfer or destroy).`);
        const row = { name, ref: str(r.ref, 200) || null, permanent: !!r.permanent, years: r.permanent ? null : (Number.isInteger(r.years) ? r.years : null), trigger: r.trigger, action: r.action,
          after_years: Number.isInteger(r.after_years) ? r.after_years : null, note: str(r.note, 1000) || null, retired: false };
        const types = Array.isArray(r.doc_types) ? r.doc_types.map(String) : [];
        out.push(`Retention rule “${name}”${types.length ? ` for ${types.join(', ')}` : ''}${r.memos ? ' and memos' : ''}`);
        work.push(async () => {
          const [rid] = await db('retention_rules').insert({ ...row, created_at: now() }); const id = typeof rid === 'object' ? rid.id : rid;
          if (types.length) await db('doc_types').whereNull('dept_id').whereIn('key', types).whereNull('retention_rule_id').update({ retention_rule_id: id });
          if (r.memos) { const S = await N.getSetting('records') || {}; if (!S.memo_rule_id) await N.putSetting('records', { ...S, memo_rule_id: id }); }
        });
      }
    }
    if (p.records && typeof p.records === 'object') {
      const x = {};
      if (Array.isArray(p.records.leads)) x.leads = p.records.leads.map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 730).slice(0, 4);
      if (Number.isInteger(p.records.package_months)) x.package_months = Math.min(60, Math.max(1, p.records.package_months));
      if (typeof p.records.legal_required === 'boolean') x.legal_required = p.records.legal_required;
      if (p.records.legal_label) x.legal_label = str(p.records.legal_label, 80);
      if (Array.isArray(p.records.release_reasons)) x.release_reasons = [...new Set(p.records.release_reasons.map(v => str(v, 200)).filter(Boolean))].slice(0, 40);
      if (typeof p.records.include_data === 'boolean') x.include_data = p.records.include_data;
      if (Object.keys(x).length) { out.push(`Records settings: ${Object.keys(x).map(k => ({ leads: 'reminder lead times', package_months: 'superseded-version offers', legal_required: 'whether Legal approves disposal', legal_label: 'the name of Legal’s approval', release_reasons: 'reasons for withholding', include_data: 'the data file' }[k])).join(', ')}`);
        work.push(async () => { const S = (await N.getSetting('records')) || {}; await N.putSetting('records', { ...S, ...x }); }); }
    }
    return { changes: out, work };
  }
  app.post('/api/admin/starter-pack', wrap(async (req, res) => {
    siteAdmin(req);
    const { changes, work } = await plan(req.body && req.body.pack);
    if (!req.body.apply) return res.json({ changes });
    for (const w of work) await w();
    await cfg.load();
    await audit(req, null, 'site.pack_import', String((req.body.pack && req.body.pack.name) || 'starter pack').slice(0, 120), { changes });
    res.json({ ok: true, changes });
  }));
}

module.exports = { mount, FORMAT };
