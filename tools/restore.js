#!/usr/bin/env node
'use strict';
// Restore PACT from a backup file (RM-13.4). See RESTORE.md for when and how to run it.
//
//   node tools/restore.js <pact-backup-….tar.gz> [--data <folder>] [--yes]
//
// Stop PACT first. The current database and uploads are moved aside into
// <data>/before-restore-<date>/ (nothing is deleted), then the backup's are put in their place.
const fs = require('fs');
const path = require('path');
const os = require('os');
const tar = require('tar');

const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const file = args.find(a => !a.startsWith('--') && a !== opt('--data'));
const DATA = path.resolve(opt('--data') || process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const die = m => { console.error(`\nRestore stopped: ${m}\n`); process.exit(1); };

(async () => {
  if (!file) die('give the backup file, for example: node tools/restore.js /backups/pact-backup-2026-12-16_0200.tar.gz');
  if (!fs.existsSync(file)) die(`can’t find ${file}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-restore-'));
  try {
    await tar.extract({ file, cwd: work, strict: true, filter: p => /^(manifest\.json|pact\.sqlite|uploads(\/[^/]+)?\/?)$/.test(p.replace(/^\.\//, '')) });
    const mf = path.join(work, 'manifest.json');
    if (!fs.existsSync(mf) || !fs.existsSync(path.join(work, 'pact.sqlite'))) die('that file isn’t a PACT backup (no manifest.json or pact.sqlite inside).');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    if (m.app !== 'PACT') die('that file isn’t a PACT backup.');
    const Database = require('better-sqlite3');
    const chk = new Database(path.join(work, 'pact.sqlite'), { readonly: true });
    const ok = chk.pragma('integrity_check', { simple: true }); chk.close();
    if (ok !== 'ok') die(`the database in the backup failed its integrity check (${ok}).`);
    console.log(`\nBackup made ${m.created_at} by PACT ${m.app_version}: ${m.docs} documents, ${m.versions} versions, ${m.users} people, ${m.files} uploaded files.`);
    console.log(`Restoring into ${DATA}`);
    if (!args.includes('--yes')) {
      process.stdout.write('PACT must be stopped. The current data is moved aside, not deleted. Type RESTORE to go ahead: ');
      const answer = await new Promise(r => process.stdin.once('data', d => r(String(d).trim())));
      if (answer !== 'RESTORE') die('nothing was changed.');
    }
    const db = path.join(DATA, 'pact.sqlite'), up = path.join(DATA, 'uploads');
    const aside = path.join(DATA, `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(DATA, { recursive: true });
    let moved = 0;
    for (const f of [db, db + '-wal', db + '-shm', up]) if (fs.existsSync(f)) { fs.mkdirSync(aside, { recursive: true }); fs.renameSync(f, path.join(aside, path.basename(f))); moved++; }
    fs.copyFileSync(path.join(work, 'pact.sqlite'), db);
    fs.cpSync(path.join(work, 'uploads'), up, { recursive: true });
    // In Docker the files must belong to the user PACT runs as.
    try { const st = fs.statSync(DATA); fs.chownSync(db, st.uid, st.gid); for (const f of fs.readdirSync(up)) fs.chownSync(path.join(up, f), st.uid, st.gid); fs.chownSync(up, st.uid, st.gid); } catch (e) { /* not root: fine */ }
    console.log(`\nDone. ${moved ? `The data that was there is in ${aside}.` : 'There was no data there before.'}\nStart PACT again and sign in to check.\n`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  process.exit(0);
})().catch(e => die(e.message));
