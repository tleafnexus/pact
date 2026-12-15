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
  - Published SOPs are readable by everyone with an account.
  - A document can be set to "department only."
  - Single sections or subsections can be ticked **Department only**. People outside the department see a numbered placeholder ("6.3 Restricted to BCECC staff"), so numbering matches for everyone.
- **Read-access requests:** someone outside a department (for example a union steward) can ask for read-only access. That department's admin approves it with a scope (published SOPs only, or including department-only parts) and an end date. Access lasts up to a year by default.
- **Memos:**
  - Editors tag a memo to the sections or paragraphs it overrides and attach the signed PDF.
  - Readers see a notice on those spots.
  - Approvers adopt, extend or rescind memos. PACT prompts when a memo's yearly review is due or its days run out, and nothing is deleted without a confirmation.
- **Works cited and internal links:** cite sources as `[@KEY]` and link to other parts as `[#6.3.1 C]`. Links follow their target when it moves.
- **Header template, cover page, automatic table of contents, blank back page, preview, print to PDF, copy text with numbers.**
- **Collapsible outline and editor:** fold sections in the sidebar and subsections in the editor; PACT remembers what you folded.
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
- **Single sign-on:** everything after sign-in depends only on `req.user` (`server/auth.js`), so county sign-in (Entra ID / AD) can replace local passwords without touching the rest.
- **Tests:** `npm test` runs the API tests (roles, publishing, restricted filtering, memos, files, access requests).

## Roadmap
- **Priority: notifications and email (SMTP).** An in-app notification bell (unread count, list, mark read, link straight to the item) plus email through SMTP (county mail server or any provider). Each person chooses per kind: in app only, email too, or off; optional daily digest instead of one email per event. Admins set up SMTP in the app, with a "send test email" button. Notices:
  - Reviews: you've been assigned a review (with subsections and due date); the review was changed (due date, subsections) or withdrawn; reminder before the due date and when overdue; a reviewer sent or amended a report (to the approver)
  - Suggested changes: a suggestion was submitted (to approvers); a decision on your suggestion: accepted, modified or rejected, with the reason (to the person who suggested it)
  - Drafts: a draft was sent for approval (to approvers); a draft was sent back for edits, with the note (to editors); a draft was published or a new version takes effect (to people who follow the document, and to reviewers and suggesters whose input went into it)
  - Memos: a memo was added that overrides a section you follow; the annual adopt / extend / rescind review is due; a memo is about to expire, and expired memos waiting for confirmation before they're purged
  - Access: a read-access request is waiting (to whoever decides them); your request was approved or denied; your read access is about to expire; your role in a department changed
  - Accounts: optional "send welcome email" when an admin creates a user (with a one-time link to set their own password, never the password itself); self-service password reset by email (time-limited, single-use link); notice when your password is changed or your account is deactivated; repeated failed sign-ins on your account
  - Following: anyone can follow a document to hear when it's published or a memo changes it
  - Personal copy (maybe keep; revisit when IT takes over): each person can add an optional personal email address as well as their work address and choose which notices go there too. Password-reset and account-security emails go to every address on file. Admins can turn the feature off site-wide, and the address is only visible to the person and site admins
  - Mail server: settings live in the app (host, port, security, username, password, from address), so moving from the interim SMTP2GO account to the county's mail relay is a settings change, not a code change. County mail filters may hold or block outside senders, so the in-app bell is the reliable channel; email is a copy
- County single sign-on (Entra ID / AD) and AD-group role mapping
- Neutral wording for any document type: PACT handles SOPs, training guides (such as SEGs), policies and more, so the app should say "document" rather than "SOP" wherever the feature isn't SOP-specific (buttons, help text, notices, sample content), with the document type shown where it matters
- County-wide, not one department: remove wording, placeholders and sample content that assume a dispatch center or one department, so any county department can use PACT as-is (department names, logos and types come from each department's own settings)
- Printable review reports: approvers can print or save as PDF one reviewer's report, or all reports for a draft combined (by section or by person, like the dashboard), for meetings about the findings. Each printout shows the document, version or draft date, reviewers, ratings, notes, and suggested changes with current and suggested wording side by side and any decisions. Printouts are marked "Review report: for internal discussion" and include department-only parts only when the approver chooses to
- Richer text editing: a formatting toolbar on each paragraph (Bold, Italic, Underline) plus Ctrl+B / Ctrl+I / Ctrl+U, instead of typing \*\*, \_\_ and \* by hand. The formatting shows while editing, not only in the preview. Pasting from Word, Outlook or a web page keeps bold, italic, underline and line breaks and drops fonts, colors and sizes, so the manual stays consistent. Leave out strikethrough and highlighting, because PACT uses those to mark changes. Formatting changes count as changes in the change marks and the list of changes
- Pictures in paragraphs: paste (Ctrl+V), drag in or upload a picture into a paragraph or list item, such as a screenshot of a CAD or radio screen. It's stored with the document's files and shown in the preview, the printed manual and PDFs, with optional resizing (small / medium / full width), a caption and alt text for screen readers. Adding, replacing or removing a picture shows as a change. A picture in a department-only part stays restricted with that part. The Word import (which now leaves pictures out) should bring them in this way too
- Light / dark mode toggle: follows the computer's setting by default, with a switch in the top bar to pick light or dark, remembered per person. Printed pages and PDFs always stay light
- Per-document roles and approval chains: a document can have its own editors and approvers on top of the department's roles. For example, a training guide where all trainers are editors and the training manager is the approver, because it's her document. Approval can also require concurrence: more than one person must approve before it publishes (for example the training manager and the department director), in order or in any order, with each approval recorded in the version history
- Optional union review step before publishing
- Sharing a department document with specific people
- Recycle bin: deleted documents are held for 30 days, so a department admin can restore one before it is removed for good
- Easier access management for many departments before county-wide roll-out (for example bulk adding people, roles by group, and one place to see who has access to what)
- Suggested changes: viewers can propose edits to specific paragraphs (with a reason); editors and up see them beside the text and accept, adapt or decline each one, and the person who suggested it is told the outcome
  - Uses the same suggest / accept / modify / reject flow as reviewers' suggested changes; review assignments can include sorting through viewers' suggestions (recommend approve, approve with amendment, reject or needs discussion; the approver makes the final call)
