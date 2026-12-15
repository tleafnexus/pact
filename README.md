# PACT
**Policy Approval & Creation Tracker**: write, approve and publish standard operating procedures, with memos, citations and access control.

## What it does
- **Outline editing:** sections → subsections → numbered paragraphs → lettered and numbered lists (A, 1, a…). Drag the ⠿ handles or use ↑ ↓; everything renumbers. A section can be marked **Preamble** (mission statement, values, code of ethics): it prints before Section I with no section or paragraph numbers.
- **Drafts and approval:** editors change a draft that saves to the server as they type. They send it for approval, which locks it. Approvers sign off changed subsections one at a time while they review; a sign-off is cleared automatically if that subsection is edited again. Nothing goes public until every change is signed off. Then the whole draft is issued at once as a new version, either now or on a chosen effective date (until then, readers keep the current version). Each changed subsection gets the name of whoever signed it off and the effective date.
- **Marking what changed:**
  - Changed words are shaded light gray with a bar in the margin. If more of a paragraph changed than the cut-off in Header template (default 50%), the whole paragraph is shaded.
  - A **summary of changes** at the front lists what was added, revised, removed and moved, with an optional reason per subsection. Paragraphs that were only renumbered aren't listed.
  - Readers can compare against any earlier version ("Mark changes since…").
  - Clicking a paragraph number shows every version where it changed, with the old and new wording.
- **Who can read what:**
  - Published documents that are open to everyone are readable by everyone with an account.
  - A document can be set to "department only."
  - Single sections or subsections can be ticked **Department only**. People outside the department see a numbered placeholder ("6.3 Restricted to BCECC staff"), so numbering matches for everyone.
- **Read-access requests:** someone outside a department (for example a union steward) can ask for read-only access. That department's admin approves it with a scope (published documents only, or including department-only parts) and an end date. Access lasts up to a year by default.
- **Memos:**
  - Editors tag a memo to the sections or paragraphs it overrides and attach the signed PDF.
  - Readers see a notice on those spots.
  - Approvers adopt, extend or rescind memos. PACT prompts when a memo's yearly review is due or its days run out, and nothing is deleted without a confirmation.
- **Works cited and internal links:** cite sources as `[@KEY]` and link to other parts as `[#6.3.1 C]`. Links follow their target when it moves.
- **Header template, cover page, automatic table of contents, blank back page, preview, print to PDF, copy text with numbers.**
- **Collapsible outline and editor:** fold sections in the sidebar and subsections in the editor; PACT remembers what you folded.
- **Formatting:** a B / I / U bar beside the paragraph you're typing in (or Ctrl+B, Ctrl+I, Ctrl+U); the formatting shows while you edit. Pasting from Word, Outlook or a web page keeps bold, italic, underline and line breaks and drops fonts, colors and sizes. Strikethrough and highlighting are left out because PACT uses them to mark changes.
- **Pictures:** paste, drag in or add a picture (🖼 on the formatting bar) in any paragraph or list item, such as a screenshot of a CAD or radio screen. Click it to set the size (small, medium, full width), alt text for screen readers and a caption. Pictures print and show in PDFs, count as changes, and stay restricted in department-only parts. Word import brings pictures in too.
- **Light and dark mode:** follows the computer by default; the ◐ button in the top bar switches between Auto, Light and Dark, remembered per person. Printing is always light.
- **Notifications:** a 🔔 in the top bar shows what needs you, with an unread count; click a notice to go straight to it. Notices cover reviews (assigned, changed, withdrawn, due soon, overdue, reports sent or changed), suggested changes and decisions on them, drafts (sent for approval, sent back, published, taking effect), memos (added, yearly review due, expiring, expired), read access (requests, decisions, access ending, role changes), your account (password changed or reset, email address changed, 5 failed sign-ins in a row, account turned off), and documents you follow (☆ Follow on any document).
- **Email:** a copy of each notice by email, through any SMTP server (set under Admin → Email, with a test button). Under 🔔 → See all and settings, each person picks per kind: email too, in PACT only, or off, and can choose one email each morning instead. A personal address can get a copy of chosen kinds (site admins can turn this off). Account notices always go to every address. Emails only say what happened and link back; they never include document text, notes or reasons. County mail filters may hold mail from outside senders, so the bell is the reliable channel.
- **Welcome emails and password reset:** an admin can add a person with “Send a welcome email”, so they choose their own password from a one-time link (7 days). “Forgot your password?” on the sign-in page emails a one-time link (1 hour). Only a hash of each link is stored.
- **Activity log** of sign-ins, edits, approvals, memo decisions and access changes.

## Roles (per department)
| Role | Can |
|---|---|
| Viewer | Read published documents, including department-only parts |
| Editor | Also change drafts, send them for approval, write memos and upload signed memos |
| Approver | Also publish, send drafts back, adopt, extend or rescind memos, and decide read-access requests |
| Admin | Also assign roles |

Who decides read-access requests (for example from union representatives) is a department setting: approvers and admins by default, or editors and up, or admins only. People who can decide see a notice on the Documents page when a request is waiting.

Site administrators can do everything, add people and add departments.

**Logos:** a site admin uploads the county logo, which is the default for every department. A department's approvers and admins can upload its own logo (Admin or Department → Logos). Every document shows its department's logo in its headers and on its cover, unless its Header template gives it its own logo or none.

## Running it on Nexus (Unraid)
You need Docker Compose (on Unraid, the **Docker Compose Manager** plugin, or the command line).

```
cd /mnt/user/appdata
git clone https://github.com/tleafnexus/pact.git
cd pact
docker compose up -d --build
```

Open `http://<server>:7228` (7228 spells PACT on a phone keypad). The first visit asks you to create the first department and your administrator account.

- **Data:** the database and uploaded memos are in `/mnt/user/appdata/pact/data`. Back up that folder.
- **Update to a new version:** `git pull && docker compose up -d --build`.
- **Running without Docker:** Node 20 or newer, then `npm ci --omit=dev && npm start`.

### Settings (environment variables)
| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `7228` | Port to listen on |
| `DATA_DIR` | `./data` | Where the SQLite database and uploads live |
| `DB_CLIENT` | `sqlite` | `pg` for PostgreSQL or `mssql` for SQL Server (install the `pg` or `tedious` package) |
| `DATABASE_URL` | | Connection string when `DB_CLIENT` isn't SQLite |
| `COOKIE_SECURE` | off | Set to `1` once PACT is served over HTTPS |
| `TZ` | `America/Denver` in docker-compose.yml | Time zone for "today": effective dates change over at local midnight |
| `SMTP_PASS` | | Mail server password, if you'd rather keep it out of the database (otherwise set it under Admin → Email) |
| `PUBLIC_URL` | | PACT's web address for links in emails, if not set under Admin → Email (for example `https://pact.thunder-dome.us`) |
| `DIGEST_HOUR` | `7` | Local hour the daily emails go out |
| `TRUST_PROXY` | off | Set to `1` behind a reverse proxy |
| `SESSION_DAYS` | `7` | How long a sign-in lasts |

## Bringing in an existing SOP
1. Get the SOP into PACT data (`.json`):
   - **Scanned PDF:** `tools/import_scanned_sop.py` runs on OCR output (see the comments at the top of the file). You give it an outline listing each subsection's title and starting page; `tools/outline-full-sop.json` is the one used for the 2017 SOP (Sections I–XII and Addendum A, from four scans). The converter ignores the scan's paragraph numbers (PACT renumbers), uses the indentation for structure, and treats A/1/a markers as list levels.
   - **Word originals** don't need any of this: choose **New document → Start from: a Word document (.docx)**. PACT reads the file in the browser. Word's heading styles become sections and subsections, its automatic numbering becomes paragraph and list levels, and typed numbers ("1.2.3", "A.", "1.", "a.") with tab indents are understood too, as is a single outline-numbered list (1 / 1.1 / 1.1.1). Typed numbers are dropped because PACT renumbers. Before the draft is created, a summary lists what was found and what was left out (cover page text, pictures, text boxes, page headers and footers, signature lines) and what's worth checking (tables brought in as text, ALL CAPS titles changed to Title Case, bold lines made headings). `tools/test_docx_import.py` checks the importer by round-tripping a known-good document through all three kinds of Word file.
2. **New document → Start from: a PACT data file**, then open the `.json`.
3. Proofread it against the binder. Until the first publish, the original approval names and dates can be edited.
4. **Publish → The existing approved SOP.** It becomes version 1 as it stands, keeping the original approval dates. Scanned signatures don't import, so the publish window can fill one approver name (and date) into every subsection that has none, all at once. Every revision after that is marked against it.

**Reviews before publishing:** an approver can ask anyone, in or outside the department (a floor rep, a Fire representative), to review chosen subsections of a draft by a due date (Draft → Reviews). The reviewer reads the draft and its marked changes but can't edit; they send back a report with overall comments and, for each subsection, a rating (no concerns / minor / needs careful consideration), notes and suggested wording. Only approvers and the reviewer see the report, and the reviewer can amend it until the draft is published. The **Reviews** dashboard groups everything by section (the manual in order, with each section's progress and who's reviewing each subsection) or by person (one card per reviewer, plus what nobody is reviewing yet). A subsection counts as reviewed once the reviewer rates it, even before they send the report. Ratings also show beside each subsection in the draft preview. Reviewers can also **suggest a change** to a specific paragraph or list item, starting from its current wording (links and citations included), with a required reason. Approvers see current and suggested text side by side with the differences marked, plus warnings if the paragraph changed since, a link no longer points anywhere, or a cited source isn't in Works cited, and then **accept** (the suggestion replaces the paragraph in the draft), **modify** (their edited version does) or **reject** it (with an optional reason). Applied suggestions go through sign-off like any other change; the reviewer's reason fills the subsection's Reason box if it's empty; reviewers see each outcome. Reviews still out don't block publishing; the approver confirms first. When the draft is published, reviews close and stay with that version (History → Reviews). While editing, **Compare** on a subsection puts the approved text beside each paragraph's editing box, with the words the draft removes struck through, so you don't lose your place in a big rewrite.
5. **Missed something in the import?** Until version 2 is published, fix the draft and choose **Publish → Correct version 1**. Version 1 is replaced in place and keeps its original approval dates; the correction and its reason are noted in the version history.

## The browser-only version
Opening `public/index.html` straight from disk (without the server) runs the original single-browser version. It saves only in that browser, and its **Save / load** data can be brought into the server version with **New document → Start from: data saved from the browser version**.

## For IT
- **Stack:** Node.js 22 and Express, with [Knex](https://knexjs.org). SQLite by default; PostgreSQL and SQL Server are supported through Knex. Plain HTML/JS front end with no build step.
- **Permissions:** every permission decision is in `server/access.js`.
- **Database changes:** schema migrations are in `server/db.js` and run on start-up.
- **Security:**
  - Passwords are hashed with scrypt.
  - Sessions use HttpOnly, SameSite=Strict cookies.
  - Requests that change data must carry an `X-PACT` header, which blocks cross-site request forgery.
  - Repeated failed sign-ins trigger a lockout.
  - Uploads are limited to PDF and images, up to 25 MB.
  - Email: the SMTP password is stored in the database's settings table unless `SMTP_PASS` is set, and it's never sent back to the browser. Emails carry no document content. “Forgot your password?” gives the same answer whether or not an account exists, and is limited to one email a minute per address.
- **Notifications:** `server/notify.js` holds the notice kinds, email sending, the daily email and scheduled reminders (checked every 5 minutes; each reminder is sent once). `test/notify.test.js` covers them with a fake mail server.
- **Single sign-on:** everything after sign-in depends only on `req.user` (`server/auth.js`), so county sign-in (Entra ID / AD) can replace local passwords without touching the rest.
- **Tests:** `npm test` runs the API tests (roles, publishing, restricted filtering, memos, files, access requests).

## Roadmap
Each item has a fixed ID (RM-01, RM-01.2 and so on) so it can be asked for by name. IDs are never reused or renumbered: a finished item is removed with its ID retired, and a new item takes the next unused number (next: RM-13). Retired: RM-01 (notifications and email).
- **RM-02** County single sign-on (Entra ID / AD) and AD-group role mapping
- **RM-03** Printable review reports: approvers can print or save as PDF one reviewer's report, or all reports for a draft combined (by section or by person, like the dashboard), for meetings about the findings. Each printout shows the document, version or draft date, reviewers, ratings, notes, and suggested changes with current and suggested wording side by side and any decisions. Printouts are marked "Review report: for internal discussion" and include department-only parts only when the approver chooses to
- **RM-04** Per-document roles and approval chains: a document can have its own editors and approvers on top of the department's roles. For example, a training guide where all trainers are editors and the training manager is the approver, because it's her document. Approval can also require concurrence: more than one person must approve before it publishes (for example the training manager and the department director), in order or in any order, with each approval recorded in the version history
- **RM-05** Optional union review step before publishing
- **RM-06** Sharing a department document with specific people
- **RM-07** Recycle bin: deleted documents are held for 30 days, so a department admin can restore one before it is removed for good
- **RM-08** Easier access management for many departments before county-wide roll-out (for example bulk adding people, roles by group, and one place to see who has access to what)
- **RM-09** Suggested changes: viewers can propose edits to specific paragraphs (with a reason); editors and up see them beside the text and accept, adapt or decline each one, and the person who suggested it is told the outcome
  - **RM-09.1** Uses the same suggest / accept / modify / reject flow as reviewers' suggested changes; review assignments can include sorting through viewers' suggestions (recommend approve, approve with amendment, reject or needs discussion; the approver makes the final call)
- **RM-10** Change drafts: publish an update to one subsection, or add a new one, on its own, without waiting for the rest of the document. Departments often issue a single policy (for example 3.16 Dress Code, 8.24 Axon Body Worn Cameras, or a new Civility policy numbered "TBD") with its own approver and date, while a larger revision of the manual is still in progress
  - **RM-10.1** Start a change draft from a document, naming the subsections it covers (existing ones, or new ones placed where they'll go, such as after 3.15). Only those subsections can be edited in it; everything else shows read-only. A document can have several change drafts open at once beside the full draft, each with its own title (such as "3.16 Dress Code update, June 2026"), sign-offs, reviews, send-back and effective date
  - **RM-10.2** Publishing a change draft issues a new version of the document that changes only its subsections. They get that draft's approver and date, and the summary of changes, change marks and "changes since" show just those subsections. Readers see the version as normal. A new subsection takes its number when it's published
  - **RM-10.3** Keeping drafts in step: when a change draft is published, its changes are copied into the full draft and into any other open change drafts, unless they changed the same subsection too. In that case, the editor sees both versions side by side and picks one or merges them, and it counts as a change to sign off. Two change drafts can't cover the same subsection at the same time, so the conflicts come only from the full draft. Moving, renumbering or deleting sections stays in the full draft, so change drafts can't reshuffle the manual
  - **RM-10.4** Signed copy: an approver can attach the signed PDF to the published change, as with memos, and it stays with that version in History
  - **RM-10.5** From a memo: "Make this permanent" on a memo starts a change draft for the subsections it overrides, with the memo's text and PDF to work from. Publishing it rescinds the memo (after a confirmation), so a temporary override becomes the subsection's own text
  - **RM-10.6** Importing a standalone policy: start a change draft from a Word file (or a hand-converted .json) for one policy, so its text goes in as that subsection's new text, with its works cited added to the document's
- **RM-11** Editions, review dates and the cover: replace "Version N" with a numbering and dates that stay meaningful over years of small changes
  - **RM-11.1** Edition and change numbers: the edition goes up only when an approver issues a full review; every other publish (a change draft or a partial revision) is the next change in that edition, and the count starts again at each new edition. Shown as "Edition 3, Change 2" ("3.2" where space is short). The running version number stays underneath for History, "Mark changes since…" and paragraph history, and the version list shows both, such as "3.2 (published 06/30/2026)". An imported document starts as Edition 1, Change 0
  - **RM-11.2** Full review: an approver can mark the whole document as reviewed and current, with or without changes, from the document or with a "This was a full review" box when publishing. Doing so starts a new edition and sets Last reviewed
  - **RM-11.3** Cover dates: Adopted (the original approval date, kept forever), Last reviewed and Last changed (the effective date of the newest version), with the edition and change underneath in smaller type. Printed manuals and PDFs show the same
  - **RM-11.4** Summary of changes by change: in a published copy, the summary and the gray shading cover every change since the current edition began (not only the newest), so the cover needs no list of changes. The summary groups them by change, newest first. Each group has a heading with the change's name, effective date and approver, and notes any signed copy, followed by its Added / Revised / Removed / Moved lists and reasons. Change drafts (RM-10) supply the names, and other changes use the publish note. A subsection changed in more than one change is listed under each. A new edition (RM-11.2) starts the summary fresh, and "Mark changes since…" still compares against any version
  - **RM-11.5** Review cycle: each document has a review cycle (annually by default, or none). The cover can show Next review due, and approvers get reminders before it's due and when it's overdue, through the notifications
  - **RM-11.6** Rewritten subsections: when most of a subsection changed (over a share set in Header template), or an editor or approver ticks "Rewritten" (they can also untick it), the summary shows one line, such as "3.16 Dress Code and Uniform Policy: rewritten. Replaces the version of 05/19/2025", with the reason, not a list of edits. In the text, a note under the subsection title ("Rewritten in Edition 3, Change 2 (07/01/2026)") replaces the shading, with the margin bar running the full length. History and "Mark changes since…" still show old and new side by side
- **RM-12** Subject-matter experts for sections: approvers can make a person responsible for keeping chosen sections or subsections current, such as Keith for QA and for working with BCSO, BCFR and AAS. They get reminders when those parts are due for review and report back
  - **RM-12.1** Permanent or one-time: when asking someone to review, the approver chooses one-time (today's review assignment, with a due date) or permanent (a standing assignment that repeats). A permanent assignment has a cycle (the document's cycle by default, or its own, such as every 6 months) and stays until the approver ends or hands it to someone else
  - **RM-12.2** When a permanent assignment comes due, PACT opens a review for that person on the current published text, with a due date, and reminds them through the notifications. They use the existing review report (rating, notes and suggested changes for each subsection), and can also answer "Reviewed: no changes needed", which records the review date for those subsections without a draft
  - **RM-12.3** Each subsection shows its subject-matter expert and when it was last reviewed, to editors and approvers. One list per department shows every permanent assignment (who covers what, last reviewed, next due, overdue), plus the parts nobody covers
  - **RM-12.4** If the person is deactivated, loses access or leaves the department, their permanent assignments are flagged to the approvers to hand to someone else, and nothing is lost
  - **RM-12.5** Reviews by subject-matter experts count toward the document's review: once every subsection has been reviewed within the cycle, the approver is told the document is ready to be marked as fully reviewed (RM-11.2)
