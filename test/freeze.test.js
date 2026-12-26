'use strict';
// RM-49.1: an existing site keeps its organization name, theme and header accent when PACT's
// built-in defaults change; a new install takes the new defaults.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-freeze-'));
const { db, migrate, migrationNames } = require('../server/db.js');
after(() => db.destroy());

test('an existing site gets today’s values written into its settings; a new one doesn’t', async () => {
  const at = migrationNames().indexOf('freezeDefaults');
  assert.ok(at > 0);
  await migrate(at); // everything before the freeze, as on a site already in use
  const get = async k => { const r = await db('settings').where({ key: k }).first(); return r ? JSON.parse(r.value) : null; };
  // a new install: no people yet, so nothing is written
  await migrate(at + 1);
  assert.equal(await get('themes'), null);
  // run it again on a site in use
  await db('pact_migrations').where({ n: at + 1 }).del();
  await db('users').insert({ username: 'someone', name: 'Some One', pass_hash: 'x', is_admin: true, created_at: new Date().toISOString() });
  await db('settings').insert({ key: 'site_settings', value: JSON.stringify({ app_subtitle: 'Kept' }), updated_at: '' });
  await migrate();
  const cfg = require('../server/cfg'), theme = require('../server/theme'), { BUILTIN_HEADER } = require('../server/defaults');
  const site = await get('site_settings');
  assert.equal(site.app_subtitle, 'Kept', 'its own settings stay');
  if (cfg.BY.org_name.def) assert.equal(site.org_name, cfg.BY.org_name.def);
  const th = await get('themes');
  assert.equal(th.active, theme.DEFAULT);
  const own = th.custom.find(t => t.id === th.active);
  if (theme.PT.BUILTIN.find(t => t.id === th.active)) assert.deepEqual(own.base, theme.PT.BUILTIN.find(t => t.id === th.active).base, 'the theme in use is now the site’s own copy');
  if (BUILTIN_HEADER.accent) assert.equal((await get('header_default')).accent, BUILTIN_HEADER.accent);
});

test('the logo older documents fall back to is kept on a site in use', async () => {
  const r = await db('settings').where({ key: 'legacy_logo' }).first();
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  if (/const LOGO='data:/.test(src)) assert.match(JSON.parse(r.value), /^data:image\//);
});
