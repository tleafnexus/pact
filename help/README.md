# Help text (RM-44)

Each guide is one Markdown file here, shown on PACT's Help page. Edit them like any other file in
PACT; changes show after PACT restarts. `tips.md` holds the small "?" tips beside less obvious
controls.

A guide starts with a few settings between `---` lines:

- `title`: the name in the Help list
- `summary`: one line under the title
- `order`: where it sits in the list (lower first)
- `who`: who sees it: `everyone`, `site-admin`, `practice` (people with a role in a practice
  department), or permission keys from `server/perms.js` separated by commas (any one is enough),
  for example `edit, approve`

Inside a guide, a part only some people should see goes between `::: who=approve` and `:::` lines.

Write for dispatch staff: short steps, the button names exactly as they appear, no jargon. Don't put
department text, names or phone numbers here; this folder is part of the code.
