# PACT
**Policy Approval & Creation Tracker**: an editor for the Emergency Communications SOP manual.

PACT is a single self-contained web page (`index.html`). Open it in a browser or serve it from any web server; nothing to install or build.

## Features
- **Outline editing:** sections → subsections → numbered paragraphs → lettered/numbered lists (A, 1, a…).
- **Automatic numbering:** drag the ⠿ handles or use ↑ ↓ to move anything; the whole hierarchy renumbers.
- **Header template:** one header design (Classic, Modern, Minimal) with logo, applied to every subsection.
- **Memos:** tag a memo to the sections or paragraphs it overrides. Tagged spots show a notice on screen and in print. Memos can run "until adopted or rescinded" (reviewed every year) or "for X days". When one is due, PACT prompts to adopt, extend or rescind. Nothing is purged without a confirmation.
- **Works cited:** cite sources as `[@KEY]`. The printed manual numbers citations and ends with a works-cited page showing where each source is cited.
- **Internal links:** link to another part of the SOP as `[#6.3.1 C]` or with the Link button. Links follow their target when it moves, and they're clickable in Preview.
- **Preview / Print to PDF:** each subsection starts a new page; "Copy text" copies a subsection with its numbers.

## Text shortcuts
| Type | Result |
|---|---|
| `**bold**` | **bold** |
| `__underline__` | underlined |
| `*italic*` | *italic* |
| `[@IPRA]` | citation to the source with key IPRA |
| `[#5.1.2]` | link to paragraph 5.1.2 (kept in step if it moves) |

In a list item: Enter adds the next item, Tab indents, Shift+Tab outdents.

## Saving
Work is saved in the browser you're using (localStorage). Use **Save / load** to copy or download the manual as `.json` for backup or to move it to another computer.

## Running on a server
Any static web server works. For example, with Docker on Unraid:

```
docker run -d --name pact -p 7228:80 -v /mnt/user/appdata/pact:/usr/share/nginx/html:ro nginx:alpine
```

Put `index.html` in `/mnt/user/appdata/pact`, then open `http://<server>:7228`. (7228 spells PACT on a phone keypad.)

## Roadmap
- Shared storage on a server (one manual for everyone instead of one per browser)
- User accounts and roles; approval chain ending with the Director
- Version history and "what changed" reports
- Attach signed memo PDFs
