'use strict';
// Database setup. SQLite by default; set DB_CLIENT=pg (Postgres) or DB_CLIENT=mssql (SQL Server)
// with DATABASE_URL to use a server database. Tables are created by the migrations below.
const path = require('path');
const fs = require('fs');
const knexLib = require('knex');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function config() {
  const client = process.env.DB_CLIENT || 'sqlite';
  if (client === 'sqlite') {
    return {
      client: 'better-sqlite3',
      connection: { filename: process.env.SQLITE_FILE || path.join(DATA_DIR, 'pact.sqlite') },
      useNullAsDefault: true,
      pool: { afterCreate: (conn, done) => { conn.pragma('journal_mode = WAL'); conn.pragma('foreign_keys = ON'); done(); } },
    };
  }
  return { client, connection: process.env.DATABASE_URL, pool: { min: 0, max: 10 } };
}

const db = knexLib(config());

// Each migration runs once, in order. Add new ones at the end; never edit an old one.
const migrations = [
  async function initial(k) {
    await k.schema.createTable('users', t => {
      t.increments('id');
      t.string('username', 80).notNullable().unique();
      t.string('name', 120).notNullable();
      t.string('pass_hash', 255).notNullable();
      t.boolean('is_admin').notNullable().defaultTo(false);
      t.boolean('active').notNullable().defaultTo(true);
      t.boolean('must_change').notNullable().defaultTo(false);
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('sessions', t => {
      t.string('token', 80).primary();
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.bigInteger('expires_at').notNullable();
    });
    await k.schema.createTable('departments', t => {
      t.increments('id');
      t.string('code', 20).notNullable().unique();
      t.string('name', 200).notNullable();
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('memberships', t => {
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable().references('departments.id').onDelete('CASCADE');
      t.string('role', 20).notNullable(); // viewer | editor | approver | admin
      t.primary(['user_id', 'dept_id']);
    });
    await k.schema.createTable('docs', t => {
      t.increments('id');
      t.integer('dept_id').notNullable().references('departments.id');
      t.string('title', 200).notNullable();
      t.string('type', 20).notNullable().defaultTo('sop'); // sop | training | reference | other
      t.string('visibility', 20).notNullable().defaultTo('all'); // all | department
      t.text('draft', 'longtext').notNullable();
      t.integer('draft_rev').notNullable().defaultTo(1);
      t.string('draft_state', 20).notNullable().defaultTo('editing'); // editing | submitted
      t.integer('submitted_by').nullable();
      t.string('submitted_at', 30).nullable();
      t.text('state_note').nullable();
      t.integer('published_version').nullable();
      t.integer('created_by').notNullable();
      t.string('created_at', 30).notNullable();
      t.integer('updated_by').nullable();
      t.string('updated_at', 30).nullable();
    });
    await k.schema.createTable('doc_versions', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.integer('version').notNullable();
      t.text('content', 'longtext').notNullable();
      t.text('note').nullable();
      t.integer('submitted_by').nullable();
      t.integer('published_by').notNullable();
      t.string('published_at', 30).notNullable();
      t.unique(['doc_id', 'version']);
    });
    await k.schema.createTable('memos', t => {
      t.string('id', 40).primary();
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.text('data', 'longtext').notNullable();
      t.integer('created_by').notNullable();
      t.string('created_at', 30).notNullable();
      t.integer('updated_by').nullable();
      t.string('updated_at', 30).nullable();
    });
    await k.schema.createTable('files', t => {
      t.string('id', 40).primary();
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('name', 255).notNullable();
      t.string('mime', 100).notNullable();
      t.integer('size').notNullable();
      t.string('stored', 255).notNullable();
      t.integer('uploaded_by').notNullable();
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('access_requests', t => {
      t.increments('id');
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable().references('departments.id').onDelete('CASCADE');
      t.text('reason').notNullable();
      t.string('status', 20).notNullable().defaultTo('pending'); // pending | approved | denied
      t.integer('decided_by').nullable();
      t.string('decided_at', 30).nullable();
      t.text('decision_note').nullable();
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('grants', t => {
      t.increments('id');
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable().references('departments.id').onDelete('CASCADE');
      t.string('scope', 20).notNullable(); // published | restricted
      t.string('expires_on', 10).notNullable(); // YYYY-MM-DD, last day of access
      t.text('reason').nullable();
      t.integer('granted_by').notNullable();
      t.string('created_at', 30).notNullable();
      t.boolean('revoked').notNullable().defaultTo(false);
    });
    await k.schema.createTable('audit', t => {
      t.increments('id');
      t.string('at', 30).notNullable();
      t.integer('user_id').nullable();
      t.integer('dept_id').nullable();
      t.string('action', 60).notNullable();
      t.string('target', 120).nullable();
      t.text('detail').nullable();
      t.index(['dept_id', 'id']);
    });
  },
  async function reviewsAndEffectiveDates(k) {
    // Section-by-section sign-off during review, and versions that take effect on a set date.
    await k.schema.alterTable('docs', t => { t.text('reviews').nullable(); });
    await k.schema.alterTable('doc_versions', t => { t.string('effective_on', 10).nullable(); });
  },
  async function baselineEffectiveDates(k) {
    // Existing SOPs published as the baseline used to get no effective date, so the cover
    // showed the day they were uploaded. Give them the newest original approval date instead.
    const rows = await k('audit').where({ action: 'doc.baseline' }).select('target');
    for (const r of rows) {
      const id = Number(String(r.target || '').replace('doc:', ''));
      const v = await k('doc_versions').where({ doc_id: id, version: 1 }).whereNull('effective_on').first();
      if (!v) continue;
      const eff = baselineDate(JSON.parse(v.content));
      if (eff) await k('doc_versions').where({ id: v.id }).update({ effective_on: eff });
    }
  },
  async function grantRole(k) {
    // Who in a department may decide read-access requests and manage read access.
    await k.schema.alterTable('departments', t => { t.string('grant_role', 20).notNullable().defaultTo('approver'); });
  },
  async function logos(k) {
    // A department's own logo (an image data URL). Without one, the county logo is used.
    await k.schema.alterTable('departments', t => { t.text('logo', 'longtext').nullable(); t.string('logo_at', 30).nullable(); });
    // Site-wide settings, such as the county logo.
    await k.schema.createTable('settings', t => { t.string('key', 60).primary(); t.text('value', 'longtext').nullable(); t.string('updated_at', 30).nullable(); });
  },
  async function reviewAssignments(k) {
    // An approver asks someone to review chosen subsections of a draft and send back a report.
    // Status: open (waiting for the report), submitted, closed (the draft was published;
    // version = the version it became) or withdrawn.
    await k.schema.createTable('assignments', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id');
      t.integer('dept_id').notNullable().references('departments.id');
      t.integer('reviewer_id').notNullable().references('users.id');
      t.integer('assigned_by').notNullable().references('users.id');
      t.text('subs').notNullable();
      t.string('due_on', 10).nullable();
      t.text('note').nullable();
      t.string('status', 12).notNullable().defaultTo('open');
      t.text('report').nullable();
      t.string('created_at', 30).notNullable();
      t.string('submitted_at', 30).nullable();
      t.string('closed_at', 30).nullable();
      t.integer('version').nullable();
      t.index(['doc_id', 'status']); t.index(['reviewer_id', 'status']);
    });
  },
  async function userTheme(k) {
    // Light / dark choice, remembered per person: null = follow the computer.
    await k.schema.alterTable('users', t => { t.string('theme', 10).nullable(); });
  },
  async function notifications(k) {
    // Email addresses and notification choices (JSON: modes per kind, personal-copy kinds, daily email).
    await k.schema.alterTable('users', t => {
      t.string('email', 200).nullable(); t.string('personal_email', 200).nullable(); t.text('notify').nullable();
      t.integer('failed_logins').notNullable().defaultTo(0);
    });
    // The bell. mailed: pending (to send now), digest (in tomorrow's daily email), sent, failed, no.
    await k.schema.createTable('notifications', t => {
      t.increments('id');
      t.integer('user_id').notNullable().references('users.id');
      t.string('cat', 20).notNullable(); t.string('kind', 40).notNullable();
      t.string('title', 500).notNullable(); t.text('body').nullable(); t.string('link', 300).nullable();
      t.integer('doc_id').nullable();
      t.string('created_at', 30).notNullable(); t.string('read_at', 30).nullable();
      t.string('mailed', 10).notNullable().defaultTo('no'); t.string('mailed_at', 30).nullable();
      t.integer('mail_tries').notNullable().defaultTo(0); t.string('mail_error', 300).nullable();
      t.boolean('security').notNullable().defaultTo(false);
      t.index(['user_id', 'read_at']); t.index(['mailed']);
    });
    await k.schema.createTable('follows', t => {
      t.integer('user_id').notNullable().references('users.id'); t.integer('doc_id').notNullable().references('docs.id');
      t.string('created_at', 30).notNullable(); t.primary(['user_id', 'doc_id']);
    });
    // One-time links for welcome emails and password resets. Only a hash of the link is stored.
    await k.schema.createTable('tokens', t => {
      t.string('id', 64).primary(); t.integer('user_id').notNullable().references('users.id');
      t.string('purpose', 12).notNullable(); t.bigInteger('expires_at').notNullable();
      t.string('created_at', 30).notNullable(); t.string('used_at', 30).nullable();
    });
    // Scheduled reminders already sent, so each goes out once.
    await k.schema.createTable('sent_keys', t => { t.string('key', 200).primary(); t.string('at', 30).notNullable(); });
  },
  async function changeDrafts(k) {
    // RM-10: change drafts update a few subsections on their own, beside the full draft.
    // overlay: { subs: { id: subsection }, refs: [new works cited] }; places: where new subsections go.
    await k.schema.createTable('change_drafts', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id');
      t.string('title', 200).notNullable();
      t.text('subs').notNullable(); t.text('places').notNullable(); t.text('overlay', 'longtext').notNullable(); t.text('base_sigs').notNullable();
      t.integer('base_version').nullable();
      t.integer('rev').notNullable().defaultTo(1);
      t.string('state', 12).notNullable().defaultTo('editing'); // editing | submitted | published | cancelled
      t.integer('submitted_by').nullable(); t.string('submitted_at', 30).nullable(); t.text('state_note').nullable();
      t.text('reviews').nullable(); t.text('conflicts').nullable();
      t.string('memo_id', 40).nullable();
      t.integer('created_by').notNullable(); t.string('created_at', 30).notNullable();
      t.integer('updated_by').nullable(); t.string('updated_at', 30).nullable();
      t.integer('published_version').nullable(); t.string('closed_at', 30).nullable();
    });
    // Subsections the full draft also changed when a change draft was published: the editor picks.
    await k.schema.alterTable('docs', t => {
      t.text('conflicts').nullable();
      t.integer('review_months').notNullable().defaultTo(12); // RM-11.5: 0 = no review cycle
      t.string('adopted_on', 10).nullable(); // RM-11.3: original approval date, when it predates PACT's version 1
    });
    // RM-11.1: edition and change numbers; RM-10: which change draft a version came from; RM-10.4 signed copy.
    await k.schema.alterTable('doc_versions', t => {
      t.integer('edition').nullable(); t.integer('change_no').nullable(); t.boolean('full_review').notNullable().defaultTo(false);
      t.integer('change_id').nullable(); t.string('title', 200).nullable(); t.integer('changed').nullable();
      t.string('signed_file', 40).nullable(); t.boolean('signed_restricted').notNullable().defaultTo(false);
    });
    await k.schema.alterTable('assignments', t => { t.integer('change_id').nullable(); });
    // Existing documents: version 1 is Edition 1, Change 0; every later version is the next change.
    const vs = await k('doc_versions').select('id', 'version');
    for (const v of vs) await k('doc_versions').where({ id: v.id }).update({ edition: 1, change_no: v.version - 1 });
  },
  async function recycleAndSuggestions(k) {
    // RM-07: a deleted document waits 30 days in the recycle bin before it's removed for good.
    await k.schema.alterTable('docs', t => { t.string('deleted_at', 30).nullable(); t.integer('deleted_by').nullable(); t.text('delete_reason').nullable(); });
    // RM-09: suggested changes from readers, on the published text.
    await k.schema.createTable('suggestions', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id');
      t.integer('user_id').notNullable().references('users.id');
      t.string('sub', 40).notNullable(); t.string('block', 40).notNullable();
      t.integer('version').nullable(); t.text('original').nullable();
      t.text('text').nullable(); t.text('why').notNullable();
      t.string('status', 12).notNullable().defaultTo('open'); // open | accepted | modified | done | declined | withdrawn
      t.integer('decided_by').nullable(); t.string('decided_at', 30).nullable(); t.text('decision_reason').nullable(); t.text('decision_text').nullable();
      t.text('recs').nullable(); // reviewers' recommendations (RM-09.1)
      t.string('created_at', 30).notNullable();
      t.index(['doc_id', 'status']);
    });
    await k.schema.alterTable('assignments', t => { t.boolean('include_sugg').notNullable().defaultTo(false); });
  },
  async function headerSetting(k) {
    // RM-14: the header template is a document setting, outside the draft. Existing documents take
    // the header their draft has now; drafts keep only the first section number.
    await k.schema.alterTable('docs', t => { t.text('header', 'longtext').nullable(); });
    await k.schema.alterTable('departments', t => { t.text('header_default').nullable(); });
    const docs = await k('docs').select('id', 'draft');
    for (const d of docs) {
      let c; try { c = JSON.parse(d.draft); } catch (e) { continue; }
      const meta = c.meta || {}, header = { ...meta }; delete header.start;
      c.meta = meta.start ? { start: meta.start } : {};
      await k('docs').where({ id: d.id }).update({ header: JSON.stringify(header), draft: JSON.stringify(c) });
    }
  },
  // RM-21 people and access. One table of assignments (doc_people) holds document roles, shares
  // and subject-matter experts; delegations, PACT groups and per-subsection review dates sit beside it.
  // Nothing existing changes: every document behaves as before until someone adds an assignment.
  async function peopleAndAccess(k) {
    await k.schema.createTable('pact_groups', t => {
      t.increments('id');
      t.string('name', 120).notNullable();
      t.integer('dept_id').nullable().references('departments.id').onDelete('CASCADE'); // null: site-wide
      t.string('ad_group', 200).nullable(); // for RM-02: the AD group this mirrors
      t.integer('created_by').nullable();
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('group_members', t => {
      t.integer('group_id').notNullable().references('pact_groups.id').onDelete('CASCADE');
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.primary(['group_id', 'user_id']);
    });
    await k.schema.createTable('group_roles', t => {
      t.integer('group_id').notNullable().references('pact_groups.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable().references('departments.id').onDelete('CASCADE');
      t.string('role', 20).notNullable(); // viewer | editor | approver
      t.primary(['group_id', 'dept_id']);
    });
    await k.schema.createTable('doc_people', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.integer('user_id').nullable().references('users.id').onDelete('CASCADE');
      t.integer('group_id').nullable().references('pact_groups.id').onDelete('CASCADE');
      t.string('role', 20).notNullable(); // editor | approver | reader (a share) | expert
      t.text('subs').nullable(); // JSON list of subsection ids; null = the whole document
      t.boolean('restricted').notNullable().defaultTo(false); // a share that includes department-only parts
      t.string('ends_on', 10).nullable(); // a share lapses after this day
      t.integer('cycle_months').nullable(); // experts: null = the document's review cycle
      t.string('next_due', 10).nullable(); // experts: when their next review opens
      t.text('note').nullable();
      t.integer('added_by').nullable();
      t.string('added_at', 30).notNullable();
      t.text('flag').nullable(); // why it needs handing to someone else (deactivated, left the department)
      t.string('flagged_at', 30).nullable();
      t.index(['doc_id']); t.index(['user_id']);
    });
    await k.schema.createTable('delegations', t => {
      t.increments('id');
      t.integer('approver_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('delegate_id').notNullable().references('users.id').onDelete('CASCADE');
      t.string('scope', 10).notNullable(); // all | dept | docs
      t.integer('dept_id').nullable();
      t.text('doc_ids').nullable();
      t.string('starts_on', 10).notNullable();
      t.string('ends_on', 10).notNullable();
      t.text('note').nullable();
      t.integer('created_by').nullable();
      t.string('created_at', 30).notNullable();
      t.string('ended_at', 30).nullable(); // ended early or cancelled
      t.integer('ended_by').nullable();
      t.text('flag').nullable(); t.string('flagged_at', 30).nullable();
    });
    await k.schema.createTable('sub_reviews', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('sub', 40).notNullable();
      t.string('reviewed_on', 10).notNullable();
      t.integer('user_id').nullable();
      t.integer('assignment_id').nullable();
      t.boolean('no_changes').notNullable().defaultTo(false);
      t.string('created_at', 30).notNullable();
      t.index(['doc_id', 'sub']);
    });
    await k.schema.alterTable('docs', t => { t.text('chain').nullable(); t.text('approvals').nullable(); });
    await k.schema.alterTable('change_drafts', t => { t.text('approvals').nullable(); });
    await k.schema.alterTable('doc_versions', t => { t.text('approvals').nullable(); t.integer('published_for').nullable(); });
    await k.schema.alterTable('assignments', t => { t.integer('expert_id').nullable(); t.integer('on_version').nullable(); });
  },
  // RM-23 permissions and custom roles. Roles become rows built from permissions (server/perms.js),
  // and a person can hold several in a department (member_roles). Everyone's current role becomes
  // the matching built-in role, so nobody's access changes. memberships stays as "is in this
  // department", with its role column kept as a summary for older reads.
  async function permissionsAndRoles(k) {
    const { PRESETS } = require('./perms');
    await k.schema.createTable('roles', t => {
      t.increments('id');
      t.string('key', 30).nullable().unique(); // built-in roles only
      t.string('name', 80).notNullable();
      t.text('description').nullable();
      t.integer('dept_id').nullable().references('departments.id').onDelete('CASCADE'); // null: county-wide
      t.boolean('builtin').notNullable().defaultTo(false);
      t.text('perms').notNullable();
      t.integer('created_by').nullable();
      t.string('created_at', 30).notNullable();
      t.string('updated_at', 30).nullable();
    });
    await k.schema.createTable('member_roles', t => {
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable().references('departments.id').onDelete('CASCADE');
      t.integer('role_id').notNullable().references('roles.id');
      t.integer('added_by').nullable();
      t.string('added_at', 30).nullable();
      t.primary(['user_id', 'dept_id', 'role_id']);
    });
    const at = new Date().toISOString(), id = {};
    for (const p of PRESETS) {
      const [rid] = (await k('roles').insert({ key: p.key, name: p.name, description: p.description, builtin: true, perms: JSON.stringify(p.perms), created_at: at }).returning('id')).map(r => r.id ?? r);
      id[p.key] = rid;
    }
    for (const m of await k('memberships').select()) await k('member_roles').insert({ user_id: m.user_id, dept_id: m.dept_id, role_id: id[m.role] || id.viewer, added_at: at });
    await k.schema.alterTable('group_roles', t => { t.integer('role_id').nullable(); });
    for (const g of await k('group_roles').select()) await k('group_roles').where({ group_id: g.group_id, dept_id: g.dept_id }).update({ role_id: id[g.role] || id.viewer });
    await k.schema.alterTable('doc_people', t => { t.integer('role_id').nullable(); });
    // a document role is now kind 'role' with any role; the old editor and approver rows map to the presets
    await k('doc_people').where({ role: 'editor' }).update({ role: 'role', role_id: id.editor });
    await k('doc_people').where({ role: 'approver' }).update({ role: 'role', role_id: id.approver });
  },
  // RM-20.2: "Next review due" on the cover is off unless someone turned it on. It came on by default
  // until now, so it's switched off wherever the header history shows nobody chose it, and taken out of
  // the county and department default headers.
  async function nextDueOffByDefault(k) {
    const J = s => { try { return JSON.parse(s); } catch (e) { return null; } };
    for (const d of await k('docs').select('id', 'header')) {
      const h = J(d.header);
      if (!h || h.coverDue !== true) continue;
      const chosen = await k('audit').where({ action: 'doc.header', target: `doc:${d.id}` }).andWhere('detail', 'like', '%coverDue%').first();
      if (!chosen) { delete h.coverDue; await k('docs').where({ id: d.id }).update({ header: JSON.stringify(h) }); }
    }
    const c = await k('settings').where({ key: 'header_default' }).first();
    const ch = c && J(c.value);
    if (ch && 'coverDue' in ch) { delete ch.coverDue; await k('settings').where({ key: 'header_default' }).update({ value: JSON.stringify(ch) }); }
    for (const d of await k('departments').whereNotNull('header_default').select('id', 'header_default')) {
      const h = J(d.header_default);
      if (h && 'coverDue' in h) { delete h.coverDue; await k('departments').where({ id: d.id }).update({ header_default: JSON.stringify(h) }); }
    }
  },
  // RM-25 dashboard: when each person last visited (so "What's changed since your last visit" has a
  // start), and the documents they pinned.
  async function dashboard(k) {
    await k.schema.alterTable('users', t => { t.string('visit_at', 30).nullable(); t.string('visit_prev', 30).nullable(); });
    await k.schema.createTable('pins', t => {
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('at', 30).notNullable();
      t.primary(['user_id', 'doc_id']);
    });
  },
  // RM-28 view as: who viewed PACT as whom, why, and when it started and ended. Tied to the admin's
  // session; scope is the departments it was limited to (null for a site admin).
  async function viewAs(k) {
    await k.schema.createTable('view_as', t => {
      t.increments('id');
      t.string('session_token', 80).notNullable().index();
      t.integer('admin_id').notNullable().references('users.id').onDelete('CASCADE');
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.string('reason', 200).notNullable();
      t.text('scope').nullable();
      t.string('started_at', 30).notNullable();
      t.string('expires_at', 30).notNullable();
      t.string('ended_at', 30).nullable();
      t.string('ended_how', 30).nullable();
    });
  },
  // RM-26 read and acknowledge: what was required when a version was published (ack_reqs), and the
  // people asked, fixed at that moment, with when each confirmed (ack_people). due_on on a person is
  // their own due date when they were asked later (they joined after it was published).
  async function readAndAcknowledge(k) {
    await k.schema.createTable('ack_reqs', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.integer('version').notNullable();
      t.string('label', 60).notNullable();
      t.text('who').notNullable();
      t.string('due_on', 10).notNullable();
      t.integer('created_by').nullable();
      t.string('created_at', 30).notNullable();
    });
    await k.schema.createTable('ack_people', t => {
      t.integer('req_id').notNullable().references('ack_reqs.id').onDelete('CASCADE');
      t.integer('user_id').notNullable().references('users.id').onDelete('CASCADE');
      t.string('added_at', 30).notNullable();
      t.string('why', 20).nullable();
      t.string('due_on', 10).nullable();
      t.string('acked_at', 30).nullable();
      t.string('acked_name', 120).nullable();
      t.primary(['req_id', 'user_id']);
    });
    await k.schema.alterTable('docs', t => { t.boolean('ack_onboard').notNullable().defaultTo(false); });
  },
  // RM-36.1: also accept suggestions from the people a document is shared with read-only.
  async function suggestShared(k) {
    await k.schema.alterTable('docs', t => { t.boolean('suggest_shared').notNullable().defaultTo(false); });
  },
  // RM-05 union shop: the site-wide list of unions; each department's setting; which read-access
  // holders are union representatives; and the meet and confer answer kept with each version or memo
  // (labor_records), corrected only by dated notes beside it (labor_notes).
  async function unionShop(k) {
    await k.schema.createTable('unions', t => {
      t.increments('id');
      t.string('name', 120).notNullable();
      t.string('code', 30).nullable();
      t.boolean('retired').notNullable().defaultTo(false);
      t.string('created_at', 30).notNullable();
    });
    const at = new Date().toISOString();
    await k('unions').insert([['Blue Collar Foreman', '3908'], ['White Collar', '2260'], ['IAFF Fire Rescue', '244'], ['Bernalillo County Deputy Sheriff’s Association', 'BCDSA'],
      ['MDC', '2499'], ['YSC', '1536'], ['Bernalillo County Court Deputies Association', 'BCCDA']].map(([name, code]) => ({ name, code, retired: false, created_at: at })));
    await k.schema.alterTable('departments', t => {
      t.boolean('union_shop').notNullable().defaultTo(false);
      t.text('union_ids').nullable();
      t.text('union_remind').nullable();
      t.text('union_question').nullable();
      t.boolean('union_notify').notNullable().defaultTo(false);
    });
    await k.schema.alterTable('grants', t => { t.integer('union_id').nullable(); });
    await k.schema.createTable('labor_records', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.integer('dept_id').notNullable();
      t.integer('version').nullable();
      t.string('memo_id', 40).nullable();
      t.string('memo_no', 80).nullable();
      t.string('kind', 20).notNullable();
      t.text('unions').notNullable();
      t.text('dates').notNullable();
      t.text('notes').nullable();
      t.text('reason').nullable();
      t.string('file_id', 40).nullable();
      t.string('file_name', 255).nullable();
      t.integer('by_id').notNullable();
      t.string('by_name', 120).notNullable();
      t.string('for_name', 120).nullable();
      t.string('at', 30).notNullable();
    });
    await k.schema.createTable('labor_notes', t => {
      t.increments('id');
      t.integer('record_id').notNullable().references('labor_records.id').onDelete('CASCADE');
      t.text('text').notNullable();
      t.integer('by_id').notNullable();
      t.string('by_name', 160).notNullable();
      t.string('at', 30).notNullable();
    });
  },
  // RM-34 document types: county-wide ones (dept_id null, kept by site admins) and a department's own
  // (kept by its admins), each with an optional starting template. docs.type holds the type's key.
  async function docTypes(k) {
    await k.schema.createTable('doc_types', t => {
      t.increments('id');
      t.string('key', 40).notNullable().unique();
      t.integer('dept_id').nullable().references('departments.id').onDelete('CASCADE');
      t.string('name', 80).notNullable();
      t.text('template').nullable();
      t.string('visibility', 20).notNullable().defaultTo('all');
      t.boolean('retired').notNullable().defaultTo(false);
      t.boolean('builtin').notNullable().defaultTo(false);
      t.string('created_at', 30).notNullable();
    });
    const at = new Date().toISOString();
    const sec = (title, subs) => ({ title, subs });
    await k('doc_types').insert([
      { key: 'sop', name: 'SOP', visibility: 'all', template: null },
      { key: 'policy', name: 'Policy', visibility: 'all', template: JSON.stringify({ policy: true, secs: [sec('Purpose', ['Purpose']), sec('Scope', ['Scope']), sec('Policy', ['Policy']), sec('Procedure', ['Procedure'])] }) },
      { key: 'training', name: 'Training guide', visibility: 'department', template: null },
      { key: 'reference', name: 'Reference', visibility: 'department', template: null },
      { key: 'other', name: 'Other', visibility: 'department', template: null },
    ].map(r => ({ ...r, dept_id: null, retired: false, builtin: true, created_at: at })));
  },
  // RM-39 agreements (CBAs): the union, term and signed copy on the document; proofreading per
  // article; transcription corrections; and readers' reports of transcription errors.
  async function agreements(k) {
    await k.schema.alterTable('docs', t => {
      t.integer('agr_union_id').nullable();
      t.string('agr_term_start', 10).nullable();
      t.string('agr_term_end', 10).nullable();
      t.string('agr_signed_on', 10).nullable();
      t.string('agr_signed_file', 40).nullable();
      t.string('agr_official_url', 500).nullable();
      t.string('agr_source', 20).nullable();
    });
    await k.schema.createTable('agr_articles', t => {
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('sec_id', 40).notNullable();
      t.integer('page').nullable();
      t.integer('proofread_by').nullable();
      t.string('proofread_name', 120).nullable();
      t.string('proofread_at', 30).nullable();
      t.string('corrected_name', 120).nullable();
      t.string('corrected_at', 30).nullable();
      t.primary(['doc_id', 'sec_id']);
    });
    await k.schema.createTable('agr_confirms', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('sec_id', 40).notNullable();
      t.integer('user_id').notNullable();
      t.string('name', 120).notNullable();
      t.string('union_name', 120).nullable();
      t.string('at', 30).notNullable();
    });
    await k.schema.createTable('agr_corrections', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('sec_id', 40).notNullable();
      t.string('node_id', 40).notNullable();
      t.integer('page').nullable();
      t.text('old_text').notNullable();
      t.text('new_text').notNullable();
      t.integer('by_id').notNullable();
      t.string('by_name', 120).notNullable();
      t.string('at', 30).notNullable();
    });
    await k.schema.createTable('agr_reports', t => {
      t.increments('id');
      t.integer('doc_id').notNullable().references('docs.id').onDelete('CASCADE');
      t.string('sec_id', 40).notNullable();
      t.string('node_id', 40).notNullable();
      t.text('quote').nullable();
      t.text('says').notNullable();
      t.integer('page').nullable();
      t.integer('user_id').notNullable();
      t.string('user_name', 120).notNullable();
      t.string('status', 20).notNullable();
      t.text('answer').nullable();
      t.string('decided_by_name', 120).nullable();
      t.string('decided_at', 30).nullable();
      t.string('created_at', 30).notNullable();
    });
    await k('doc_types').insert({ key: 'agreement', name: 'Agreement', visibility: 'all', template: null, dept_id: null, retired: false, builtin: true, created_at: new Date().toISOString() });
  },
  // RM-40: which lists on the Documents page each person has folded or unfolded
  async function listFolds(k) {
    await k.schema.alterTable('users', t => { t.text('folds').nullable(); });
  },
  // RM-32 (first round): retention rules, non-records, archive, legal holds, Records Liaisons
  async function records(k) {
    await k.schema.createTable('retention_rules', t => {
      t.increments('id'); t.string('name', 120).notNullable(); t.string('ref', 200).nullable();
      t.boolean('permanent').notNullable().defaultTo(false); t.integer('years').nullable();
      t.string('trigger', 20).notNullable(); t.string('action', 20).notNullable(); t.integer('after_years').nullable();
      t.text('note').nullable(); t.boolean('retired').notNullable().defaultTo(false); t.string('created_at', 30);
    });
    const [rid] = await k('retention_rules').insert({ name: 'Policies and procedures', ref: '1.21.2.511 NMAC, Policies and Procedures', permanent: true, years: null, trigger: 'obsolete', action: 'transfer', after_years: 1,
      note: 'Starting rule from RM10 and 1.21.2.511 NMAC; confirm with the county Records Manager.', retired: false, created_at: new Date().toISOString() });
    await k.schema.alterTable('doc_types', t => { t.integer('retention_rule_id').nullable(); });
    await k('doc_types').update({ retention_rule_id: rid });
    await k.schema.alterTable('docs', t => {
      t.boolean('non_record').notNullable().defaultTo(false); t.text('non_record_reason').nullable(); t.integer('non_record_by').nullable(); t.string('non_record_at', 30).nullable();
      t.string('archived_at', 30).nullable(); t.string('archived_on', 10).nullable(); t.integer('archived_by').nullable(); t.text('archive_reason').nullable();
      t.integer('retention_rule_id').nullable(); t.text('retention_reason').nullable();
    });
    await k.schema.alterTable('departments', t => { t.integer('records_liaison').nullable(); });
    await k.schema.createTable('legal_holds', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.string('ref', 120).notNullable(); t.text('reason').nullable();
      t.integer('placed_by').nullable(); t.string('placed_at', 30); t.integer('lifted_by').nullable(); t.string('lifted_at', 30).nullable(); t.text('lift_note').nullable();
    });
    await k('settings').insert({ key: 'records', value: JSON.stringify({ memo_rule_id: rid }), updated_at: new Date().toISOString() });
  },
  // RM-47: first and last name (split from the one name at the last space; odd ones are listed for a
  // site admin to check), and an optional preferred name. users.name stays the legal full name.
  async function names(k) {
    const { split } = require('./names');
    await k.schema.alterTable('users', t => { t.string('first_name', 80).nullable(); t.string('last_name', 80).nullable(); t.string('preferred_name', 80).nullable(); t.text('name_check').nullable(); });
    for (const u of await k('users').select('id', 'name')) {
      const p = split(u.name);
      await k('users').where({ id: u.id }).update({ first_name: p.first || u.name, last_name: p.last, name_check: p.check || null });
    }
  },
  // RM-47.4: names as they were. A row is added whenever a name changes, so records made before the
  // change show the name used at the time.
  async function nameHistory(k) {
    await k.schema.createTable('name_history', t => { t.increments('id'); t.integer('user_id').notNullable().index(); t.string('name', 160).notNullable(); t.string('since', 30).notNullable(); });
  },
  // RM-46: retired departments
  async function retiredDepts(k) {
    await k.schema.alterTable('departments', t => { t.string('retired_at', 30).nullable(); t.integer('retired_by').nullable(); t.text('retire_reason').nullable(); });
  },
  // RM-35: shared definitions (a department's list, or the county's when dept_id is empty)
  async function glossary(k) {
    await k.schema.createTable('glossary', t => {
      t.increments('id'); t.integer('dept_id').nullable().index(); t.string('term', 120).notNullable(); t.text('meaning').notNullable(); t.text('note').nullable();
      t.integer('created_by').nullable(); t.integer('updated_by').nullable(); t.string('updated_at', 30);
    });
  },
  // A Section sent for approval from the full draft becomes a change draft marked from_full
  async function sectionSend(k) {
    await k.schema.alterTable('change_drafts', t => { t.boolean('from_full').notNullable().defaultTo(false); t.string('sec_id', 40).nullable(); });
  },
  // ...or from a change draft (parent_id): the Section's subsections move out of it while they wait
  async function sectionParent(k) {
    await k.schema.alterTable('change_drafts', t => { t.integer('parent_id').nullable(); });
  },
  // RM-48 practice departments
  async function practiceDepts(k) {
    await k.schema.alterTable('departments', t => { t.boolean('practice').notNullable().defaultTo(false); t.integer('practice_of').nullable(); t.integer('practice_clean_days').nullable(); });
  },
  // RM-39.9 to 39.11: a new signed version of an agreement, being reviewed before it goes live
  async function agrLoads(k) {
    await k.schema.createTable('agr_loads', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.string('kind', 20).notNullable(); t.string('name', 120).notNullable();
      t.string('signed_on', 10).nullable(); t.string('effective_on', 10).nullable(); t.string('term_start', 10).nullable(); t.string('term_end', 10).nullable();
      t.text('reopened'); t.string('source', 20); t.text('incoming'); t.text('cmp'); t.text('decisions'); t.text('log');
      t.boolean('second_check').notNullable().defaultTo(false); t.string('signed_file', 64).nullable(); t.string('state', 20).notNullable(); t.text('state_note').nullable();
      t.integer('created_by'); t.string('created_name', 200); t.string('created_at', 30); t.integer('finished_by').nullable(); t.string('finished_name', 200).nullable();
      t.integer('confirmed_by').nullable(); t.string('done_at', 30).nullable(); t.integer('version').nullable();
    });
  },
  // RM-39.6 amendments to agreements (MOUs, side letters), and agreements replacing older ones
  async function agrAmendments(k) {
    await k.schema.createTable('agr_amendments', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.string('title', 120).notNullable(); t.string('kind', 30);
      t.string('signed_on', 10).nullable(); t.string('effective_on', 10).nullable(); t.string('ends_on', 10).nullable();
      t.text('articles'); t.text('paras'); t.string('signed_file', 64).nullable();
      t.integer('created_by'); t.string('created_name', 200); t.string('created_at', 30);
      t.string('removed_at', 30).nullable(); t.string('removed_by', 200).nullable(); t.text('removed_reason').nullable();
    });
    await k.schema.alterTable('docs', t => { t.integer('agr_replaces').nullable(); t.integer('agr_replaced_by').nullable(); });
  },
  // RM-31 release copies: redaction profiles per document, and a record of every release
  async function releases(k) {
    await k.schema.createTable('release_profiles', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.string('name', 80).notNullable();
      t.text('parts'); t.text('reasons'); t.text('known');
      t.integer('updated_by'); t.string('updated_name', 200); t.string('updated_at', 30);
    });
    await k.schema.createTable('releases', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.integer('dept_id'); t.integer('version').notNullable();
      t.integer('profile_id').nullable(); t.string('profile_name', 80).nullable(); t.string('on_date', 10).nullable();
      t.text('withheld'); t.string('request_no', 80).nullable(); t.string('recipient', 200).nullable(); t.text('note').nullable();
      t.integer('by_id'); t.string('by_name', 200); t.string('at', 30); t.string('stored', 80); t.integer('size'); t.string('sha256', 64); t.integer('pages').nullable();
    });
  },
  // RM-32.5 / 32.6 transfers to Records, Legal's approval, disposal, and what stays behind
  async function transfers(k) {
    await k.schema.createTable('records_transfers', t => {
      t.increments('id'); t.integer('doc_id').notNullable().index(); t.string('kind', 20).notNullable(); t.text('versions');
      t.string('package_sha', 64).nullable(); t.string('package_at', 30).nullable();
      t.string('records_name', 200).nullable(); t.string('records_on', 10).nullable(); t.string('records_ref', 120).nullable(); t.integer('records_by').nullable(); t.string('records_at', 30).nullable();
      t.string('legal_name', 200).nullable(); t.string('legal_on', 10).nullable(); t.string('legal_ref', 120).nullable(); t.integer('legal_by').nullable(); t.string('legal_at', 30).nullable();
      t.string('disposed_at', 30).nullable(); t.integer('disposed_by').nullable();
      t.string('created_at', 30); t.integer('created_by');
    });
    await k.schema.createTable('disposed_docs', t => {
      t.integer('id').primary(); t.integer('dept_id'); t.string('dept_code', 20); t.string('title', 300); t.string('type', 30);
      t.string('first_published', 30).nullable(); t.string('archived_on', 10).nullable(); t.string('archive_reason', 1000).nullable(); t.integer('versions');
      t.text('transfer'); t.string('disposed_at', 30); t.string('disposed_by', 200);
    });
  },
  // RM-49.1: an existing site keeps exactly how it looks today. PACT's built-in organization name,
  // color theme and header accent are about to change for new installs, so on a site that already
  // has people, today's values are written into its own settings wherever it hasn't set them.
  async function freezeDefaults(k) {
    if (!(await k('users').first())) return; // a new install takes the new defaults
    const get = async key => { const r = await k('settings').where({ key }).first(); try { return r && r.value ? JSON.parse(r.value) : null; } catch (e) { return null; } };
    const put = async (key, v) => { const row = { key, value: JSON.stringify(v), updated_at: new Date().toISOString() }; if (await k('settings').where({ key }).first()) await k('settings').where({ key }).update(row); else await k('settings').insert(row); };
    const cfg = require('./cfg'), theme = require('./theme'), { BUILTIN_HEADER } = require('./defaults');
    // organization name
    const site = (await get('site_settings')) || {};
    if (site.org_name === undefined && cfg.BY.org_name.def) { site.org_name = cfg.BY.org_name.def; await put('site_settings', site); }
    // the theme in use becomes the site's own copy, so it stays even if PACT stops shipping it
    const th = (await get('themes')) || {}, custom = Array.isArray(th.custom) ? th.custom : [];
    const active = typeof th.active === 'string' ? th.active : theme.DEFAULT;
    const b = theme.PT.BUILTIN.find(t => t.id === active);
    if (b && !custom.some(t => t.id === active)) custom.push({ id: b.id, name: b.name, base: { ...b.base }, over: JSON.parse(JSON.stringify(b.over || { light: {}, dark: {} })), updated_at: new Date().toISOString(), by: 'PACT (kept from the built-in theme)' });
    await put('themes', { ...th, active, custom });
    // the header accent
    const hd = (await get('header_default')) || {};
    if (!hd.accent && BUILTIN_HEADER.accent) { hd.accent = BUILTIN_HEADER.accent; await put('header_default', hd); }
  },

  // RM-49.1, continued: documents that never chose a logo show the logo PACT used to ship with. On a
  // site already in use that picture becomes the site's own setting, so those documents look the same
  // once PACT stops shipping it.
  async function freezeLogo(k) {
    if (!(await k('users').first()) || await k('settings').where({ key: 'legacy_logo' }).first()) return;
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const m = src.match(/const LOGO='(data:image\/[a-z]+;base64,[A-Za-z0-9+\/=]+)'/);
    if (m) await k('settings').insert({ key: 'legacy_logo', value: JSON.stringify(m[1]), updated_at: new Date().toISOString() });
  },

];

// The date an imported, already-approved SOP took effect: its newest subsection approval date.
function baselineDate(content) {
  let max = '';
  ((content && content.secs) || []).forEach(s => (s.subs || []).forEach(u => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(u.date || '') && u.date > max) max = u.date;
  }));
  return max || null;
}

// upto: stop after that many migrations (tests use it to build an older database and upgrade it).
async function migrate(upto) {
  if (!(await db.schema.hasTable('pact_migrations'))) {
    await db.schema.createTable('pact_migrations', t => { t.integer('n').primary(); t.string('at', 30); });
  }
  const done = new Set((await db('pact_migrations').select('n')).map(r => r.n));
  for (let i = 0; i < Math.min(migrations.length, upto || Infinity); i++) {
    if (done.has(i + 1)) continue;
    await db.transaction(async trx => {
      await migrations[i](trx);
      await trx('pact_migrations').insert({ n: i + 1, at: new Date().toISOString() });
    });
  }
}

module.exports = { db, migrate, DATA_DIR, baselineDate, migrationCount: () => migrations.length, migrationNames: () => migrations.map(f => f.name) };
