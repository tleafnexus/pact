'use strict';
// Backups (RM-13). Once a night PACT writes one file with everything needed to bring it back:
//   pact-backup-YYYY-MM-DD_HHMM.tar.gz
//     manifest.json   what's in it, when, from which PACT
//     pact.sqlite     the database, copied with SQLite's online backup (safe while PACT runs)
//     uploads/        memo PDFs, pictures and signed copies
// Backups are kept for BACKUP_KEEP_DAYS (30) in BACKUP_DIR (map it to another disk or a network
// share). BACKUP_COPY_DIR, if set, gets a second copy of each one (for example a share on another
// server, or a folder synced to cloud storage). BACKUP_AFTER is an optional command run after each
// backup with the file's path as its last argument (for example an rclone copy), set by whoever runs
// the server, never from the web page.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const tar = require('tar');
const { db, DATA_DIR } = require('./db');

const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
const COPY_DIR = process.env.BACKUP_COPY_DIR || '';
const KEEP_DAYS = Math.max(1, Number(process.env.BACKUP_KEEP_DAYS) || 30);
const HOUR = Number(process.env.BACKUP_HOUR ?? 2);
const AFTER = process.env.BACKUP_AFTER || '';
const NAME_RE = /^pact-backup-\d{4}-\d{2}-\d{2}_\d{4}\.tar\.gz$/;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const now = () => new Date().toISOString();
const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;

async function getState() {
  const r = await db('settings').where({ key: 'backup' }).first();
  try { return r ? JSON.parse(r.value) : {}; } catch (e) { return {}; }
}
async function setState(v) {
  const row = { key: 'backup', value: JSON.stringify(v), updated_at: now() };
  if (await db('settings').where({ key: 'backup' }).first()) await db('settings').where({ key: 'backup' }).update(row);
  else await db('settings').insert(row);
}
const sqliteFile = () => (db.client.config.client === 'better-sqlite3' ? db.client.config.connection.filename : null);

function list() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter(n => NAME_RE.test(n)).map(name => {
    const st = fs.statSync(path.join(BACKUP_DIR, name));
    return { name, size: st.size, at: st.mtime.toISOString() };
  }).sort((a, b) => b.name.localeCompare(a.name));
}

let running = null;
// Make one backup now. Returns { name, size, docs, files }. Only one runs at a time.
function run(reason = 'scheduled') {
  if (running) return running;
  running = (async () => {
    const started = new Date(), name = `pact-backup-${stamp(started)}.tar.gz`;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-backup-'));
    try {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const file = sqliteFile();
      if (!file) throw new Error('Automatic backups cover the built-in SQLite database only. With PostgreSQL or SQL Server, use that database’s own backups and back up the uploads folder.');
      const Database = require('better-sqlite3');
      const src = new Database(file, { readonly: true, fileMustExist: true });
      try { await src.backup(path.join(work, 'pact.sqlite')); } finally { src.close(); }
      // Check the copy opens and count what's in it, for the manifest and the admin page.
      const chk = new Database(path.join(work, 'pact.sqlite'), { readonly: true });
      let docs, versions, users, ok;
      try {
        ok = chk.pragma('integrity_check', { simple: true });
        docs = chk.prepare('select count(*) n from docs').get().n;
        versions = chk.prepare('select count(*) n from doc_versions').get().n;
        users = chk.prepare('select count(*) n from users').get().n;
      } finally { chk.close(); }
      if (ok !== 'ok') throw new Error(`The database copy failed its integrity check (${ok}).`);
      fs.mkdirSync(path.join(work, 'uploads'), { recursive: true });
      let files = 0;
      if (fs.existsSync(UPLOAD_DIR)) for (const f of fs.readdirSync(UPLOAD_DIR)) {
        const p = path.join(UPLOAD_DIR, f);
        if (fs.statSync(p).isFile()) { fs.copyFileSync(p, path.join(work, 'uploads', f)); files++; }
      }
      const manifest = { app: 'PACT', app_version: require('../package.json').version, created_at: started.toISOString(), reason, database: 'pact.sqlite', docs, versions, users, files,
        restore: 'See RESTORE.md in the PACT repository.' };
      fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest, null, 2));
      const tmp = path.join(BACKUP_DIR, `.${name}.part`);
      await tar.create({ gzip: true, file: tmp, cwd: work, portable: true }, ['manifest.json', 'pact.sqlite', 'uploads']);
      fs.renameSync(tmp, path.join(BACKUP_DIR, name));
      const size = fs.statSync(path.join(BACKUP_DIR, name)).size;
      let copied = null, after = null;
      if (COPY_DIR) {
        try { fs.mkdirSync(COPY_DIR, { recursive: true }); fs.copyFileSync(path.join(BACKUP_DIR, name), path.join(COPY_DIR, name)); prune(COPY_DIR); copied = 'ok'; }
        catch (e) { copied = e.message; }
      }
      if (AFTER) after = await runAfter(path.join(BACKUP_DIR, name));
      prune(BACKUP_DIR);
      const warn = [copied && copied !== 'ok' ? `The second copy (BACKUP_COPY_DIR) failed: ${copied}` : '', after && after !== 'ok' ? `The command after the backup (BACKUP_AFTER) failed: ${after}` : ''].filter(Boolean).join(' ');
      await setState({ ...(await getState()), last_at: started.toISOString(), last_ok: true, last_error: warn || null, last_name: name, last_size: size, last_ok_at: started.toISOString(), docs, files });
      return { name, size, docs, versions, files, warning: warn || null };
    } catch (e) {
      await setState({ ...(await getState()), last_at: started.toISOString(), last_ok: false, last_error: String(e.message).slice(0, 500) });
      throw e;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      running = null;
    }
  })();
  return running;
}
function runAfter(file) {
  return new Promise(resolve => {
    // Split like a shell would for simple quoted words, without running a shell.
    const parts = (AFTER.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(x => x.replace(/^["']|["']$/g, ''));
    if (!parts.length) return resolve('ok');
    execFile(parts[0], [...parts.slice(1), file], { timeout: 30 * 60e3 }, (err, out, errOut) => resolve(err ? String(errOut || err.message).trim().slice(0, 300) : 'ok'));
  });
}
function prune(dir) {
  const cut = Date.now() - KEEP_DAYS * 864e5;
  for (const n of fs.readdirSync(dir)) if (NAME_RE.test(n) && fs.statSync(path.join(dir, n)).mtimeMs < cut) fs.rmSync(path.join(dir, n), { force: true });
}

// Called every few minutes: back up once a day from BACKUP_HOUR (local time), and tell site admins
// when a backup failed or none has worked for two days.
async function tick(N, d = new Date()) {
  if (process.env.BACKUP_OFF === '1' || !sqliteFile()) return;
  const st = await getState(), today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const lastLocal = st.last_at ? (x => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`)(new Date(st.last_at)) : null;
  if (d.getHours() >= HOUR && lastLocal !== today) {
    try { const r = await run('scheduled'); if (r.warning) await tell(N, `backup-warn:${r.name}`, `The backup ran, but: ${r.warning}`); }
    catch (e) { await tell(N, `backup-fail:${today}`, `Last night’s PACT backup failed: ${e.message}`); }
  }
  const okAt = st.last_ok_at ? new Date(st.last_ok_at).getTime() : null;
  if (okAt && Date.now() - okAt > 2 * 864e5) await tell(N, `backup-stale:${today}`, `PACT hasn’t made a backup that worked for more than two days (the last was ${st.last_ok_at.slice(0, 10)})`);
}
async function tell(N, key, title) {
  if (await db('sent_keys').where({ key }).first()) return;
  await db('sent_keys').insert({ key, at: now() });
  const admins = (await db('users').where({ is_admin: true, active: true }).select('id')).map(r => r.id);
  await N.notify(admins, { cat: 'admin', kind: 'backup.problem', title, link: '#admin/site/backups' });
}

module.exports = { run, list, getState, tick, BACKUP_DIR, COPY_DIR, KEEP_DAYS, HOUR, NAME_RE, AFTER, sqliteFile };
