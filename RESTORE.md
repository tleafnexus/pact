# Backing up and restoring PACT

## What gets backed up

Once a night (2 a.m. local time by default), PACT writes one file:

    pact-backup-2026-12-16_0200.tar.gz

It holds everything needed to bring PACT back:

| Inside | What it is |
| --- | --- |
| `manifest.json` | When it was made, by which PACT version, and how many documents, versions, people and files it has |
| `pact.sqlite` | The whole database: every document, draft, edition, memo, review, suggestion, account and setting, and who has access to what (roles and custom roles, document roles, shares, subject-matter experts, approval chains, delegations, groups). Copied with SQLite's online backup, so it's consistent even though PACT is running |
| `uploads/` | Memo PDFs, pictures and signed copies |

Backups are kept for 30 days, then deleted. Site admins can see them, make one now and download one under **Admin → Backups**. If a backup fails, or none has worked for two days, site admins get a notice (🔔, and email if set up).

The backup file contains department-only parts and account details (password hashes, email addresses). Store it like the server itself: not in a personal cloud account, and not emailed.

## Where backups go

Set these in `docker-compose.yml`:

| Setting | Default | What it does |
| --- | --- | --- |
| `BACKUP_DIR` | `/data/backups` | Where backups are written. Map it to a different disk or share than `/data`, so a failed disk doesn't take both |
| `BACKUP_COPY_DIR` | (none) | A second folder that gets a copy of every backup, for example a share on another server, or a folder synced to cloud storage. Kept for the same 30 days |
| `BACKUP_AFTER` | (none) | A command to run after each backup, with the file's path added at the end. For example `rclone copy --config /config/rclone.conf` plus a destination, to send it off-site. Set only here, never from the web page |
| `BACKUP_KEEP_DAYS` | `30` | How many days of backups to keep |
| `BACKUP_HOUR` | `2` | The local hour the nightly backup runs |
| `BACKUP_OFF` | (none) | Set to `1` to turn nightly backups off (for example when IT backs up the database server itself) |

On Unraid (Nexus), a good setup is `/mnt/user/backups/pact:/backups` with `BACKUP_DIR=/backups`, on a share that isn't on the same disk as the appdata share.

Automatic backups cover the built-in SQLite database. If PACT is moved to PostgreSQL or SQL Server, use that database's own backups, and back up the `uploads` folder with them.

## Restoring

Use this when the server or disk was lost, the database is damaged, or something was deleted by mistake and is past the 30-day recycle bin. Restoring puts PACT back exactly as it was when the backup was made: anything done after that is lost, so pick the newest backup that's from before the problem.

1. **Stop PACT.**

       docker compose stop pact

2. **Put the backup file where the container can see it,** for example in the backups folder (`/backups` in the container).

3. **Run the restore** with the backup file. It checks the file, shows what's in it, and asks you to type `RESTORE`:

       docker compose run --rm pact node tools/restore.js /backups/pact-backup-2026-12-16_0200.tar.gz

   The current database and uploads are moved aside into `/data/before-restore-<date>/`, not deleted, so a wrong restore can be undone the same way by hand.

4. **Start PACT** and sign in to check that the documents are there.

       docker compose start pact

Without Docker, stop the server, run `node tools/restore.js <file> --data <data folder>`, and start it again.

A backup made before people and access (RM-21) or custom roles (RM-23) restores fine on a newer PACT: when it starts, PACT adds the tables the backup doesn't have yet and gives everyone the built-in role matching their old one, so every document works as it did. Restoring an older backup does lose any document roles, shares, experts, approval chains, delegations and groups set up after it was made, so check the People panels of the documents you rely on.

To restore onto a new server, set up PACT there as in the README (don't do the first-run setup), then follow the steps above. A new server needs the same `COOKIE_SECURE`, `TRUST_PROXY` and mail settings; the mail password, if it was set with `SMTP_PASS`, isn't in the backup.

## Testing a restore

Do this once when backups are first set up, and again after big changes, without touching the real PACT:

1. Download a backup from **Admin → Backups**.
2. On any computer with Docker, start a second, empty copy of PACT in another folder (another port, for example `7229:7228`), stop it, and restore the backup into it as above.
3. Start it, sign in with your usual account, and check a few documents, their history and a memo's PDF. Then delete the test copy.

The automated tests (`test/backup.test.js`) do the same on every change: they make a backup, restore it into a fresh data folder, start PACT on it and check that the documents, versions and files are all there.
