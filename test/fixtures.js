'use strict';
// Made-up setup the tests share (PACT ships with no unions or retention rules: RM-49.2).
// Run right after migrate(), as a site would after importing its starter pack.
const { db } = require('../server/db.js');
const UNIONS = [['Dispatchers Guild', '101'], ['Office Staff', '202'], ['DOA', '303'], ['Youth Services', '404']];
async function seed() {
  const at = new Date().toISOString();
  if (!(await db('unions').first())) await db('unions').insert(UNIONS.map(([name, code]) => ({ name, code, retired: false, created_at: at })));
  if (!(await db('retention_rules').first())) {
    const [rid] = await db('retention_rules').insert({ name: 'Policies and procedures', ref: 'Example state schedule 4.2.1', permanent: true, years: null, trigger: 'obsolete', action: 'transfer', after_years: 1,
      note: 'Made-up starting rule for tests.', retired: false, created_at: at });
    const id = typeof rid === 'object' ? rid.id : rid;
    await db('doc_types').update({ retention_rule_id: id });
    const r = await db('settings').where({ key: 'records' }).first(); const v = r ? JSON.parse(r.value) : {};
    v.memo_rule_id = id; await db('settings').where({ key: 'records' }).update({ value: JSON.stringify(v) });
  }
}
module.exports = { seed, UNIONS };
