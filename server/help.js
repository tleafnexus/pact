'use strict';
// RM-44 In-app help. Guides are Markdown files in help/ (edited with the rest of PACT); each says who
// sees it, and parts of a guide can be for some people only. tips.md holds the "?" tips.
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const { makeCtx, can } = require('./access');
const { KEYS } = require('./perms');

const DIR = path.join(__dirname, '..', 'help');
let CACHE = null;
function load() {
  if (CACHE) return CACHE;
  const guides = [], tips = {};
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.md') && f !== 'README.md' && f !== 'tips.md').sort()) {
    const raw = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r\n/g, '\n');
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
    if (!m) continue;
    const meta = {};
    m[1].split('\n').forEach(l => { const i = l.indexOf(':'); if (i > 0) meta[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
    guides.push({ key: f.replace(/^\d+-/, '').replace(/\.md$/, ''), title: meta.title || f, summary: meta.summary || '', order: Number(meta.order) || 99,
      who: (meta.who || 'everyone').split(',').map(s => s.trim()).filter(Boolean), body: m[2].trim() });
  }
  guides.sort((a, b) => a.order - b.order);
  const t = fs.existsSync(path.join(DIR, 'tips.md')) ? fs.readFileSync(path.join(DIR, 'tips.md'), 'utf8').replace(/\r\n/g, '\n') : '';
  t.split(/\n## /).slice(1).forEach(b => { const i = b.indexOf('\n'); tips[b.slice(0, i).trim()] = b.slice(i + 1).trim(); });
  CACHE = { guides, tips };
  return CACHE;
}

// What this person can do anywhere: permission keys from any department role or document role.
async function abilities(user) {
  const ctx = await makeCtx(user), have = new Set(['everyone']);
  if (user.is_admin) have.add('site-admin');
  const depts = await db('departments').whereNull('retired_at').select('id');
  for (const d of depts) for (const k of KEYS) if (can(ctx, d.id, k)) have.add(k);
  Object.values(ctx.docPerms || {}).forEach(s => s.forEach(k => have.add(k)));
  for (const p of (ctx.practice || new Map()).values()) if ((ctx.roleIds[p.id] || []).length) have.add('practice');
  // the records people, County Legal and Records Liaisons
  if (HH && HH.recordsCan) { const r = await HH.recordsCan(user); if (r.records || r.holds || r.liaison) have.add('records'); }
  return have;
}
const allowed = (who, have) => who.some(w => have.has(w));
// Keep only the parts of a guide this person may see (::: who=perm ... :::).
function filter(body, have) {
  return body.replace(/^::: who=([^\n]+)\n([\s\S]*?)^:::\s*$/gm, (all, who, inner) => (allowed(who.split(',').map(s => s.trim()), have) ? inner : '')).replace(/\n{3,}/g, '\n\n').trim();
}

let HH = null;
function mount(app, H) {
  HH = H;
  const { wrap, need } = H;
  app.get('/api/help', wrap(async (req, res) => {
    const u = need(req), have = await abilities(u), { guides } = load();
    res.json(guides.filter(g => allowed(g.who, have)).map(g => ({ key: g.key, title: g.title, summary: g.summary, body: filter(g.body, have) })));
  }));
  app.get('/api/help/tips', wrap(async (req, res) => { need(req); res.json(load().tips); }));
}
module.exports = { mount, load, filter, abilities };
