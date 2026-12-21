# Agreement exchange format (version 1)

PACT reads agreements, such as collective bargaining agreements (CBAs), from a JSON file in this format.
PACT defines the format now so that BargainFlow, or HR by hand, can produce it later (RM-39.12). Version 1 is
what PACT reads today.

A file in this format is treated as coming from the electronic original. It isn't OCR'd, so the
proofreading in PACT is only a check against the signed PDF.

## Example

```json
{
  "format": "pact-agreement",
  "format_version": 1,
  "produced_by": "BargainFlow 0.3",
  "agreement": {
    "title": "MDC Collective Bargaining Agreement 2025–2028",
    "union_code": "2499",
    "term": { "start": "2025-07-01", "end": "2028-06-30" },
    "version_name": "Signed agreement",
    "signed_on": "2025-06-20",
    "kind": "full",
    "reopened": [],
    "articles": [
      {
        "number": "1",
        "title": "Recognition",
        "text": ["The County recognizes the Union as the exclusive representative of …"]
      },
      {
        "number": "12",
        "title": "Hours of Work",
        "sections": [
          { "number": "1", "title": "Workweek", "text": ["The normal workweek is forty (40) hours."] },
          { "number": "3", "title": "Overtime", "text": ["Overtime is paid at one and one-half times …", "Second paragraph …"] }
        ]
      }
    ]
  },
  "attachments": [
    { "role": "signed", "name": "MDC CBA 2025-2028 signed.pdf", "mime": "application/pdf", "data_base64": "JVBERi0xLjQK…" }
  ]
}
```

## Fields

| Field | Required | Meaning |
|---|---|---|
| `format` | yes | Always `"pact-agreement"`. |
| `format_version` | yes | `1`. PACT refuses a file with a higher version than it knows. |
| `produced_by` | no | Free text naming the program or person that made the file. |
| `agreement.title` | no | Title shown in PACT. The person bringing it in can change it. |
| `agreement.union_code` | no | The union's local number or short code from PACT's site-wide list (Admin → Site → Unions), such as `"2499"` or `"BCDSA"`. PACT picks the union by this code, and the person can change it. |
| `agreement.term.start`, `.end` | no | The term, as `YYYY-MM-DD`. |
| `agreement.version_name` | no | For example `"Signed agreement"` or `"2026 reopener"`; from BargainFlow also `"Current contract (no TAs yet)"`, `"Tentative agreements so far"` or `"Tentative agreement"`. PACT shows it as sent. |
| `agreement.signed_on` | no | Signing date, as `YYYY-MM-DD`. |
| `agreement.kind` | no | `"full"` or `"reopener"`. It's reserved for loading new signed versions (RM-39.9 and RM-39.10). Version 1 of PACT brings in every file as a whole agreement. |
| `agreement.reopened` | no | For a reopener, the reopened article numbers (strings). It's reserved like `kind`. |
| `agreement.articles[]` | yes | The articles, in order. |
| `articles[].number` | yes | The article's own number as printed (`"12"`, `"12A"`, `"XII"`). PACT keeps it as given, so citations match the contract. |
| `articles[].title` | no | The article title, without the number. |
| `articles[].kind` | no | `"article"`, `"appendix"` or `"other"`. Appendices show as "Appendix A" and list with the appendices; `"other"` (or an empty `number`) is a part without an article number, such as the opening "AGREEMENT" or a signature page. Without `kind`, a part with a number is an article. |
| `articles[].fingerprint` | no | `"sha256:"` plus the hex SHA-256 (UTF-8) of these lines joined with `\n`, no final newline: first `number<TAB>title` of the part; then, in reading order (each paragraph followed by its items, depth first), one line per paragraph or item, `number<TAB>text`, with an empty number for a plain string paragraph. PACT recomputes it on import and says whether the text matches or names the parts that don't; a mismatch doesn't block the import. A match shows nothing changed on the way; it doesn't count as proofreading, since the signed PDF governs. Parts with `sections[]` aren't checked yet: how sections are counted is still to be agreed. |
| `articles[].text[]` | no | Paragraphs that come before the article's first section, or the whole article when it has no sections. |
| `articles[].sections[]` | no | The sections, each with `number` (as printed, such as `"3"` or `"12.3"`), `title` and `text[]` (its paragraphs). |
| a paragraph in any `text[]` | | Either a string, or `{ "number": "3.1", "text": "…", "items": [ { "number": "3.1.1", "text": "…" } ] }` for a numbered paragraph and its numbered items. Numbers are kept as printed. |
| a paragraph's `table` | no | Rows of cells (`[["cell", "cell"], …]`). PACT ignores it for now: the paragraph's `text` holds the same rows with cells joined by `" \| "`, the way the Word import stores tables. |
| `agreement.title_page` | no | The title page's lines. PACT leaves it out, as the Word import does. |
| `bargainflow` | no | BargainFlow's own information (its table, export time, articles agreed and still open). PACT ignores it. |
| `attachments[]` | no | Files that come with the agreement. `role: "signed"` with `mime: "application/pdf"` is kept as the signed copy. `data_base64` holds the file's bytes. |

Paragraph text is plain text. `**bold**`, `*italic*` and `__underline__` are kept as PACT formatting.

## Rules for changes

- New optional fields can be added without changing `format_version`. PACT ignores fields it doesn't
  know, and a producer may leave out any field that isn't required.
- A change that would make an old reader misread a file raises `format_version`. Examples are a renamed
  field, a changed meaning, or a field that becomes required.
- PACT keeps reading every earlier version.
