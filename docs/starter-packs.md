# Starter packs

A starter pack is one JSON file that holds an organization's setup, so a new PACT site can start the way another one did, or a site can be rebuilt. A site admin imports one under **Admin → Site → Settings → Import a starter pack…** (or during first-run setup) and exports the site's own setup from the same place.

Importing shows what would change first, then adds what's new. It never deletes or renames anything already on the site:

- Unions, document types and retention rules are added when the site has none with the same name (or key).
- The organization name, help contact, logo, header defaults and records settings in the pack replace the site's.
- The theme is added as one of the site's themes, or updated if one has the same name, and becomes the theme everyone sees. A theme people couldn't read (below WCAG AA) is refused.

Every field is optional. Unknown fields are ignored.

```json
{
  "format": "pact-starter-pack",
  "format_version": 1,
  "name": "Example County setup",
  "org_name": "Example County",
  "help_contact": "Records office, ext. 1234",
  "logo": "data:image/png;base64,…",
  "theme": {
    "name": "Example County",
    "base": { "primary": "#1d4f7a", "dark": "#0f2a44", "soft": "#9fb3c8", "attention": "#d97706", "tint": "#eaf1f8", "text": "#222222" },
    "over": { "light": {}, "dark": {} }
  },
  "header_default": { "layout": "classic", "accent": "#1d4f7a", "font": "arial" },
  "unions": [ { "name": "Office Staff Association", "code": "202" } ],
  "doc_types": [ { "key": "bulletin", "name": "Bulletin", "visibility": "all", "template": null } ],
  "retention_rules": [
    {
      "name": "Policies and procedures",
      "ref": "State schedule reference",
      "permanent": true,
      "years": null,
      "trigger": "obsolete",
      "action": "transfer",
      "after_years": 1,
      "note": "",
      "doc_types": ["sop", "policy", "training", "reference", "other"],
      "memos": true
    }
  ],
  "records": {
    "leads": [90, 30],
    "package_months": 12,
    "legal_required": true,
    "legal_label": "Legal approval",
    "release_reasons": ["Personal information"],
    "include_data": true
  }
}
```

## Fields

| Field | What it sets |
| --- | --- |
| `format`, `format_version` | Required: `"pact-starter-pack"` and `1` |
| `name` | What the pack is called (shown when importing) |
| `org_name` | Organization name (sign-in page, emails, PDF author) |
| `help_contact` | Who to contact with questions about PACT |
| `logo` | Organization logo, a PNG, JPEG or WebP data URL (up to 1.5 MB), used on printed headers when a department has none |
| `theme` | A color theme: six base colors (`primary`, `dark`, `soft`, `attention`, `tint`, `text`, each `#rrggbb`) and optional `over` colors for light and dark |
| `header_default` | The default printed header (layout, accent, font, logo, contents, cover, page numbers…), as under Admin → Branding → Default header |
| `unions` | Employee unions: `name` and optional `code` |
| `doc_types` | Extra document types: `key` (letters, digits, `-` and `_`), `name`, `visibility` (`all` or `department`), optional `template` |
| `retention_rules` | Rules from the state's schedule: `name`, `ref`, `permanent` or `years`, `trigger` (`created`, `obsolete`, `archived` or `term_end`), `action` (`transfer` or `destroy`), `after_years`, `note`; `doc_types` lists the document types it becomes the default for (only types without one), and `memos: true` makes it the rule for memos |
| `records` | Records settings: reminder `leads` (days), `package_months`, `legal_required`, `legal_label`, `release_reasons`, `include_data` |
