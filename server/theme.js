'use strict';
// RM-29 color themes. The theme code (built-in themes, working out light and dark colors from six
// base colors, and the WCAG AA contrast check) lives once, in public/index.html between the
// THEME-CORE markers, so the page and the server always agree. The chosen theme applies to the
// whole organization; each person still picks light, dark or automatic in Account → Appearance.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { db } = require('./db');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const m = src.match(/\/\*THEME-CORE-START\*\/([\s\S]*?)\/\*THEME-CORE-END\*\//);
if (!m) throw new Error('public/index.html is missing the theme code (THEME-CORE markers).');
const PT = vm.runInNewContext(`${m[1]};PT`, {});
const DEFAULT = 'neutral';
const MAX_CUSTOM = 30;

async function load() {
  const row = await db('settings').where({ key: 'themes' }).first();
  let v = {}; try { v = row && row.value ? JSON.parse(row.value) : {}; } catch (e) { v = {}; }
  return { active: typeof v.active === 'string' ? v.active : DEFAULT, custom: Array.isArray(v.custom) ? v.custom : [] };
}
async function save(v) {
  const row = { key: 'themes', value: JSON.stringify(v), updated_at: new Date().toISOString() };
  if (await db('settings').where({ key: 'themes' }).first()) await db('settings').where({ key: 'themes' }).update(row);
  else await db('settings').insert(row);
}
const builtin = id => PT.BUILTIN.find(t => t.id === id);
const find = (v, id) => v.custom.find(t => t.id === id) || builtin(id) || null; // a site's own copy wins (RM-49.1)
const out = t => ({ id: t.id, name: t.name, builtin: !!t.builtin, base: t.base, over: t.over || { light: {}, dark: {} }, updated_at: t.updated_at || null, by: t.by || null });

module.exports = function mount(app, H) {
  const { wrap, need, fail, audit } = H;
  const siteAdmin = req => { need(req); if (!req.user.is_admin) fail(403, 'Only site admins can change the color theme.'); };
  // Clean and check a theme someone saved or imported; refuse one people can't read.
  const valid = body => {
    const t = PT.clean(body);
    if (!t) fail(400, 'A theme needs six colors (primary, dark, soft accent, attention, tint and text), each written like #285952.');
    const bad = PT.check(PT.resolve(t));
    if (bad.length) fail(400, `People couldn’t read this theme. ${bad.length} color pair${bad.length === 1 ? ' is' : 's are'} below WCAG AA: ${bad.slice(0, 6).map(b => b.text).join('; ')}${bad.length > 6 ? '; …' : ''}.`);
    return t;
  };

  // Everyone, signed in or not (the sign-in page uses it too).
  app.get('/api/theme', wrap(async (req, res) => {
    const v = await load();
    res.json({ active: v.active, theme: out(find(v, v.active) || builtin(DEFAULT)) });
  }));

  app.get('/api/admin/themes', wrap(async (req, res) => {
    siteAdmin(req);
    const v = await load();
    res.json({ active: find(v, v.active) ? v.active : DEFAULT, themes: [...PT.BUILTIN.filter(b => !v.custom.some(c => c.id === b.id)), ...v.custom].map(out) });
  }));

  app.post('/api/admin/themes', wrap(async (req, res) => {
    siteAdmin(req);
    const v = await load();
    if (v.custom.length >= MAX_CUSTOM) fail(400, `There can be up to ${MAX_CUSTOM} themes. Delete one you don’t use first.`);
    const t = valid(req.body);
    const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    v.custom.push({ id, ...t, updated_at: new Date().toISOString(), by: req.user.name });
    await save(v);
    await audit(req, null, req.body && req.body.imported ? 'theme.import' : 'theme.add', t.name);
    res.json({ ok: true, id });
  }));

  app.put('/api/admin/themes/:id', wrap(async (req, res) => {
    siteAdmin(req);
    const v = await load();
    if (builtin(req.params.id) && !v.custom.some(t => t.id === req.params.id)) fail(400, 'Built-in themes can’t be changed. Make a copy and change that.');
    const i = v.custom.findIndex(t => t.id === req.params.id);
    if (i < 0) fail(404, 'That theme is gone.');
    const t = valid(req.body);
    v.custom[i] = { ...v.custom[i], ...t, updated_at: new Date().toISOString(), by: req.user.name };
    await save(v);
    await audit(req, null, 'theme.edit', t.name);
    res.json({ ok: true });
  }));

  app.delete('/api/admin/themes/:id', wrap(async (req, res) => {
    siteAdmin(req);
    const v = await load();
    if (builtin(req.params.id) && !v.custom.some(t => t.id === req.params.id)) fail(400, 'Built-in themes can’t be deleted.');
    const t = v.custom.find(x => x.id === req.params.id);
    if (!t) fail(404, 'That theme is gone.');
    v.custom = v.custom.filter(x => x.id !== t.id);
    if (v.active === t.id) v.active = DEFAULT;
    await save(v);
    await audit(req, null, 'theme.delete', t.name);
    res.json({ ok: true, active: v.active });
  }));

  // Which theme everyone sees.
  app.put('/api/admin/theme', wrap(async (req, res) => {
    siteAdmin(req);
    const v = await load();
    const t = find(v, String((req.body && req.body.id) || ''));
    if (!t) fail(404, 'That theme is gone.');
    v.active = t.id;
    await save(v);
    await audit(req, null, 'theme.use', t.name);
    res.json({ ok: true });
  }));
};
module.exports.PT = PT;

module.exports.DEFAULT = DEFAULT;
// The active theme's light colors (for emails and anything else drawn outside the page)
module.exports.colors = async () => { const v = await load(); const t = find(v, v.active) || builtin(DEFAULT); const r = PT.resolve(t); return r.light || r; };
