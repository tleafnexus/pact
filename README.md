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
- **Suggested changes from readers:** anyone who can read the published document can point at a paragraph or list item and click **Suggest a change**: new wording (optional) and a reason (required). Editors and approvers see each suggestion beside its paragraph in the draft, and under **Suggestions** on the document bar, and accept it, change it before accepting, mark it as done (if they made the change by hand), or decline it with a reason. The person who suggested it is told, and can follow their suggestions under **Your suggestions**. Accepted wording goes into the draft and needs sign-off like any other change. When asking for a review, an approver can also ask the reviewer to sort the readers' suggestions on those subsections: the reviewer recommends approve, approve with an amendment, reject or needs discussion, and an editor or approver still decides.
- **Printable review reports:** from the Reviews dashboard (or one reviewer's report), **Print…** prints or saves as PDF one report or all of them combined, by section or by person, with ratings, notes, and suggested changes with the current and suggested wording side by side and any decisions. Every page is marked "Review report: for internal discussion". Department-only parts are left out unless you tick to include them.
- **Recycle bin:** deleting a document moves it to the recycle bin on the Documents page for 30 days, where a department admin can restore it with everything in it, or delete it for good sooner. After 30 days it's removed automatically.
- **Change drafts:** update one subsection (or a few), or add a new one, and publish it on its own while a bigger revision carries on in the full draft. Start one from **Change drafts** on the document bar: name it, tick the subsections it changes, and add any new ones (placed after a given subsection). Only those subsections can be edited in it; the rest shows read-only. Each change draft has its own sign-offs, reviews, send-back and effective date, and two can't cover the same subsection. Publishing it issues the next change of the document with just those subsections changed, and copies them into the full draft. If the full draft had changed the same subsection, the editor sees both side by side and keeps one (keeping the draft's text means it needs sign-off). The same happens the other way round when a full version is published while a change draft is open. Start one from a memo with **Make this permanent** (publishing it rescinds the memo), or fill it from a Word file for a standalone policy. Attach the signed PDF when publishing, or later from History.
- **Editions and review dates:** versions are numbered “Edition 3, Change 2” (3.2). A new edition starts only with a full review: tick “This was a full review” when publishing, or use **Mark as fully reviewed, no changes** in History. Every other publish is the next change. The cover shows Adopted, Last reviewed, Last changed and (optionally) Next review due, with the edition underneath. Each document has a review cycle (yearly by default, set in Settings, or none); approvers are reminded 30 days before a full review is due and when it's overdue.
- **Summary of changes by change:** a published copy's summary covers every change since its edition began, grouped by change (newest first) with its name, effective date, approver and any signed copy. A subsection that mostly changed (over the share set in Header template), or that an editor ticks as **Rewritten**, gets one line (“rewritten, replaces the version of…”) and a note under its title instead of shading every edit.
- **Notifications:** a 🔔 in the top bar shows what needs you, with an unread count; click a notice to go straight to it. Notices cover reviews (assigned, changed, withdrawn, due soon, overdue, reports sent or changed), suggested changes and decisions on them, drafts (sent for approval, sent back, published, taking effect), memos (added, yearly review due, expiring, expired), read access (requests, decisions, access ending, role changes), your account (password changed or reset, email address changed, 5 failed sign-ins in a row, account turned off), and documents you follow (☆ Follow on any document).
- **Email:** a copy of each notice by email, through any SMTP server (set under Admin → Email, with a test button). Under 🔔 → See all and settings, each person picks per kind: email too, in PACT only, or off, and can choose one email each morning instead. A personal address can get a copy of chosen kinds (site admins can turn this off). Account notices always go to every address. Emails only say what happened and link back; they never include document text, notes or reasons. County mail filters may hold mail from outside senders, so the bell is the reliable channel.
- **Welcome emails and password reset:** an admin can add a person with “Send a welcome email”, so they choose their own password from a one-time link (7 days). “Forgot your password?” on the sign-in page emails a one-time link (1 hour). Only a hash of each link is stored.
- **Name changes:** site admins can change a person's full name and username (Admin → People and roles → Edit…), for a typo or a marriage. The new name shows everywhere from then on; approval stamps on versions already published keep the name as it was signed. The person gets a notice, and keeps their password.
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
Each item has a fixed ID (RM-01, RM-01.2 and so on) so it can be asked for by name. IDs are never reused or renumbered: a finished item is removed with its ID retired, and a new item takes the next unused number (next: RM-20). Retired: RM-01 (notifications and email), RM-03 (printable review reports), RM-07 (recycle bin), RM-09 (suggested changes from readers), RM-10 (change drafts), RM-11 (editions and review dates).
- **RM-02** County single sign-on (Entra ID / AD) and AD-group role mapping
- **RM-04** Per-document roles and approval chains: a document can have its own editors and approvers on top of the department's roles. For example, a training guide where all trainers are editors and the training manager is the approver, because it's her document. Approval can also require concurrence: more than one person must approve before it publishes (for example the training manager and the department director), in order or in any order, with each approval recorded in the version history
- **RM-05** Optional union review step before publishing
- **RM-06** Sharing a department document with specific people
- **RM-08** Easier access management for many departments before county-wide roll-out (for example bulk adding people, roles by group, and one place to see who has access to what)
- **RM-12** Subject-matter experts for sections: approvers can make a person responsible for keeping chosen sections or subsections current, such as Keith for QA and for working with BCSO, BCFR and AAS. They get reminders when those parts are due for review and report back
  - **RM-12.1** Permanent or one-time: when asking someone to review, the approver chooses one-time (today's review assignment, with a due date) or permanent (a standing assignment that repeats). A permanent assignment has a cycle (the document's cycle by default, or its own, such as every 6 months) and stays until the approver ends or hands it to someone else
  - **RM-12.2** When a permanent assignment comes due, PACT opens a review for that person on the current published text, with a due date, and reminds them through the notifications. They use the existing review report (rating, notes and suggested changes for each subsection), and can also answer "Reviewed: no changes needed", which records the review date for those subsections without a draft
  - **RM-12.3** Each subsection shows its subject-matter expert and when it was last reviewed, to editors and approvers. One list per department shows every permanent assignment (who covers what, last reviewed, next due, overdue), plus the parts nobody covers
  - **RM-12.4** If the person is deactivated, loses access or leaves the department, their permanent assignments are flagged to the approvers to hand to someone else, and nothing is lost
  - **RM-12.5** Reviews by subject-matter experts count toward the document's review: once every subsection has been reviewed within the cycle, the approver is told the document is ready to be marked as fully reviewed (RM-11.2)
- **RM-13** Backups: everything lives in one SQLite database file plus the uploads folder, so a failed disk loses every edition, signed copy and review
  - **RM-13.1** Nightly backup of the database and uploads, made safely while PACT is running (SQLite's online backup, not a plain file copy), kept for 30 days, in a folder that can be mapped to another disk or a network share
  - **RM-13.2** Optional copy somewhere else (for example a second server or cloud storage), so a backup survives the loss of Nexus itself
  - **RM-13.3** Site admins can see when the last backup ran and whether it worked, download a backup, and are notified if one fails or none has run for two days
  - **RM-13.4** Written restore steps, tested by restoring a backup into a fresh copy of PACT, for the handover to county IT
- **RM-14** Header changes without a new change: the header template (layout, organization, document name, accent color, page font, logo, approval line, table of contents, cover page and its subtitle, blank back page, and the change-marking cut-offs) becomes a document setting outside the draft. Changing it doesn't need sign-off, doesn't publish a version, doesn't move the change number or the Last changed date (RM-11), and never appears in the summary of changes or change marks, because it doesn't change what the document says
  - **RM-14.1** Approvers (and department admins) can change it at any time, even while a draft is with approvers, with a preview first. Saving applies it straight away to the published copy, every open draft and change draft, and printouts or PDFs made from then on, including reprints of older versions
  - **RM-14.2** Each header change is recorded in the activity log (who, when, what changed from and to), and a short "Header history" under History lists them, separate from the versions
  - **RM-14.3** First section number stays part of the content and goes through a draft as now, because it renumbers every section and changes how paragraphs are cited. Section and subsection titles are content too
  - **RM-14.4** Preamble pages: the header change applies the same way to preamble sections (mission statement, values and the like), whose headers use the same layout, accent color, logo and font, so the whole document always matches
  - **RM-14.5** Default header for new documents: a site admin sets a county-wide default header, and each department's admins or approvers can set the department's own default (layout, accent color, page font, logo, approval line, table of contents, cover page, blank back page and change-marking cut-offs). The organization comes from the department's name, and the document name from the document type (SOP, Training and so on). Every new document starts from its department's default (or the county default), however it's created: blank, sample, Word file or .json. A .json keeps its own header only if the person chooses to
  - **RM-14.6** Apply a default to existing documents: from the department's default header, approvers can apply it to all or chosen documents in the department at once, after a preview of which documents change. Each one is logged as a header change (RM-14.2), with no new change number
- **RM-15** Automatic blank back page: PACT adds the blank back page only when it's needed for double-sided printing. With an even number of pages, it adds one blank page, so the last sheet's back is blank, like a back cover. With an odd number, the printer already leaves the last sheet's back blank, so no page is added
  - **RM-15.1** Counting pages: the browser's print window splits pages without telling PACT how many there are, so the preview lays out real pages first (for example with Paged.js, an open-source library served by PACT itself, not from an outside site) and then counts them. Printing and Save as PDF use that same layout, so the count matches what comes out of the printer
  - **RM-15.2** The "Add a blank back page" checkbox becomes Automatic (the default, and part of the default header in RM-14.5), Always or Never. The count is made fresh each time, so it stays right as the document grows, and for every print: a whole document, a single version, a draft or reprints of older versions
  - **RM-15.3** Check that a 300-page manual still lays out in a few seconds, and show "Preparing pages…" while it does
- **RM-16** Page numbers: once PACT lays out real pages (RM-15.1), it prints page numbers in the header or footer and the table of contents shows the page each section and subsection starts on. Both always match what's printed, including pages added by the automatic blank back page
  - **RM-16.1** Numbering style, chosen in the header template (and the default header, RM-14.5): continuous through the document (1, 2, 3…), or by section (V-1, V-2…) so a single updated section can be reprinted and swapped into a binder without throwing off every page number after it. The cover, table of contents and blank pages aren't numbered, and preamble pages can use small Roman numerals (i, ii…)
  - **RM-16.2** "of N" is off by default (just "Page 3"), with a checkbox to show "Page 3 of 7". With numbering by section, N is that section's page count
  - **RM-16.3** Table of contents page numbers sit right-aligned after a dotted leader. In PDFs, each table of contents entry also links to its page
- **RM-17** Back to the table of contents: a small "Back to contents" button floats in the bottom corner of the preview and the reader's view. It appears once you've scrolled past the table of contents and takes you straight back to it
  - **RM-17.1** If the document has no table of contents, or only one section is shown, it goes to the top of the document instead and says "Back to top". It's hidden when printing, and also works from the keyboard and with screen readers
  - **RM-17.2** In PDFs, which can't have a floating button, a small "Contents" link in each page's header or footer goes back to the table of contents (with the PDF links in RM-16.3)
- **RM-18** Word import fixes, found by comparing a Word import with a hand-converted .json of the same document (Workplace Music Guidelines)
  - **RM-18.1** One heading level: when a document has only one level of headings (for example a Title and three Heading 1s), the import asks whether each heading becomes a section, or a subsection of one section named after the Title. The default is subsections when there's a Title. The import never creates a subsection that just repeats its section's name; a section's text before its first subsection goes into a subsection named for its content or "General"
  - **RM-18.2** Bullets as rules: bullets (or other unnumbered list items) directly under a heading, with no lead-in sentence, become numbered paragraphs (1.1.1). Bullets after a lead-in sentence (such as one ending in ":") stay lettered list items under it. The import summary says how many were treated each way, and an option forces either
  - **RM-18.3** The Word Title becomes the suggested document name (already) and, with RM-18.1, the section title; it's no longer counted as "cover text left out"
  - **RM-18.4** A preview of the outline (sections, subsections, first words of each paragraph) before the draft is created, so these choices can be changed and checked
- **RM-19** No empty publishes: publishing is refused when nothing in the text changed since the last version ("Nothing to publish. To record a review with no changes, use Mark as reviewed; header changes apply without publishing."). Until RM-14, a header-only change still needs a publish, so this goes with or after RM-14
