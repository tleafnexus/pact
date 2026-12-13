#!/usr/bin/env python3
"""Turn OCR'd pages of a scanned SOP into PACT document data (JSON).

Usage:
  pdftoppm -r 300 -gray -png SOP.pdf pg
  for f in pg-*.png; do tesseract "$f" "${f%.png}" --psm 6 tsv; done
  python3 import_scanned_sop.py OUTLINE.json PAGES_DIR > sop.json

OUTLINE.json lists the subsections and the page each one starts on, for example:
  {"org": "...", "start": 5, "skip_pages": [66, 67],
   "sections": [{"title": "Media Requests and Response",
                 "subs": [{"title": "Media Policy", "page": 1, "date": "2017-12-11"}, ...]}]}

Paragraph numbers in the scan are ignored: PACT renumbers everything, which also fixes
numbering mistakes in the original. Layout (indentation and spacing) decides what is a
numbered paragraph, a list item, a heading or plain text. Always proofread the result.
"""
import csv, json, re, sys, secrets

def uid(): return secrets.token_hex(4)

def page_lines(d, p):
    import glob, os
    path = next((f for f in (f'{d}/pg-{p:02d}.tsv', f'{d}/pg-{p:03d}.tsv') if os.path.exists(f)), None)
    if path is None: return []
    rows = list(csv.DictReader(open(path, encoding='utf-8'), delimiter='\t', quoting=csv.QUOTE_NONE))
    L = {}
    for r in rows:
        if r['level'] != '5' or not (r['text'] or '').strip(): continue
        L.setdefault((r['block_num'], r['par_num'], r['line_num']), []).append(r)
    out = []
    for ws in L.values():
        ws.sort(key=lambda r: int(r['left']))
        # specks and stray marks in the margin would throw off the indentation
        while len(ws) > 1 and not re.search(r'[A-Za-z0-9]', ws[0]['text']) and not re.match(r'^\|[.,]$', ws[0]['text']): ws.pop(0)
        out.append({'y': int(ws[0]['top']), 'x': int(ws[0]['left']), 't': ' '.join(w['text'] for w in ws)})
    return sorted(out, key=lambda l: l['y'])

JUNK_END = re.compile(r'(\s+[|!¦\\/_~=:;,.\'"`’‘\-—]+|\s+[il]|\s+\d)$')
def clean(t):
    t = t.replace(' ', ' ')
    t = re.sub(r'^[\s|_~=:;\'"`‘’,.—\-]+(?=\S)', '', t)
    prev = None
    while prev != t:
        prev = t; t = JUNK_END.sub('', t).rstrip()
    t = re.sub(r'\s+\|\s+', ' ', t)
    return re.sub(r'\s{2,}', ' ', t).strip()

NUM = re.compile(r'^[\s.]*\d*\.?\d+\.\d+[.,]?\s*[—\-|]?\s*(.*)$')
MARK = re.compile(r'^(?:\(?([A-Za-z]|\d{1,2}|[ivx]{1,4}|\|)[.,)])\s+(.*)$')

def caps_heading(t):
    letters = [c for c in t if c.isalpha()]
    return 2 <= len(t.split()) <= 7 and not t.endswith('.') and letters and sum(c.isupper() for c in letters) / len(letters) > 0.85

def looks_heading(t):
    words = t.split()
    if not words or len(words) > 8 or t.endswith('.'): return False
    letters = [c for c in t if c.isalpha()]
    caps = letters and sum(c.isupper() for c in letters) / len(letters) > 0.8
    return caps or t.endswith(':') or (len(words) <= 4 and all(w[:1].isupper() for w in words if w[:1].isalpha()))

ROMAN = {'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'}
def kind_of(m, stack):
    if m.isdigit(): return '1'
    if len(m) == 1 and m.isupper(): return 'A'
    if m in ROMAN: return 'i'
    if m == 'i':  # letter i after h, otherwise roman one
        for k, _, _, last in reversed(stack):
            if k == 'a': return 'a' if last == 'h' else 'i'
    return 'a'

def parse_sub(lines, marker_x=380):
    """Lines (with x, y, text) of one subsection -> PACT blocks.
    The marker style (A., 1., a.) decides the list level, as in the original; indentation and
    spacing decide whether a plain line continues the text above or starts something new."""
    blocks, cur, stack = [], None, []   # stack: [(kind, item, x, last_marker)]
    last = None
    def add_block(typ, text):
        nonlocal cur, stack
        cur = {'id': uid(), 'type': typ, 'text': text, 'items': []}; blocks.append(cur); stack = []
    for ln in lines:
        x, raw = ln['x'], ln['t']
        raw = re.sub(r'^[\s_~=:;\'"`‘’,—\-]*\|[.,]\s', 'l. ', raw)          # "|." is OCR for "l."
        raw = re.sub(r'^[\s_~=:;\'"`‘’,—\-]*0[.,]\s', 'o. ', raw)            # "0." is OCR for "o."
        t = clean(raw)
        if not t: continue
        same_page = last is not None and ln['page'] == last['page']
        gap = ln['y'] - last['y'] if same_page else 0
        last = ln
        big = gap > 95
        if x < 340 and marker_x >= 340 and re.match(r'^[\s.]*\d', t):
            m = NUM.match(t)
            if m: add_block('p', clean(m.group(1))); continue
        mk = MARK.match(t) if x >= marker_x else None
        if mk:
            if cur is None or cur['type'] == 'h': add_block('t', '')
            k = kind_of(mk.group(1), stack)
            same = [i for i, e in enumerate(stack) if e[0] == k]
            near = [i for i in same if abs(stack[i][2] - x) <= 40]
            if near: depth = near[-1]                  # same style, same indentation: same level
            elif same and all(x > stack[i][2] + 40 for i in same) and stack and x > stack[-1][2] - 40:
                depth = len(stack)                     # same style used again further in (1. > A. > 1.)
            elif same: depth = same[0]
            else: depth = len(stack)
            stack = stack[:depth]
            item = {'id': uid(), 'text': clean(mk.group(2)), 'items': []}
            (stack[-1][1]['items'] if stack else cur['items']).append(item)
            stack.append((k, item, x, mk.group(1))); continue
        if big and caps_heading(t):
            add_block('h', t); continue
        if big and stack and len(t) < 70 and x > stack[-1][2] + 260 and not t.endswith('.'):
            add_block('h', t); continue                   # a centered subheading inside a list
        item_text_x = stack[0][2] + 60 if stack else None
        starts_new = cur is None or (big and (not stack or x < item_text_x - 25)) or (big and cur['type'] == 't' and not stack and x < 400 and looks_heading(t))
        if starts_new:
            add_block('h' if looks_heading(t) and (big or cur is None) else 't', t); continue
        if cur['type'] == 'h':
            add_block('t', t); continue
        target = stack[-1][1] if stack else cur
        last_line = target['text'].rsplit('\n', 1)[-1]
        if len(last_line) < 45 and len(t) < 45 and target['text']:
            target['text'] += '\n' + t; continue          # short lines in a row: a table or column list
        sep = '' if target['text'].endswith('-') else ' '   # keep hyphens: "on-" + "duty" -> "on-duty"
        target['text'] = (target['text'] + sep + t).strip()
    # drop empty blocks and specks OCR read as text ("t", "kw", ". ,")
    blocks = [b for b in blocks if b['items'] or (b['text'] and (len(re.sub(r'[^A-Za-z0-9]', '', b['text'])) > 3 or b['type'] == 'p'))]
    # A table that follows a paragraph (short lines, e.g. a time chart) belongs to that paragraph.
    out = []
    for b in blocks:
        short = lambda t: all(len(x) < 45 for x in t.split('\n'))
        if out and b['type'] in ('h', 't') and not b['items'] and short(b['text']) and out[-1]['type'] == 'p' and (
                '\n' in b['text'] or (len(out) >= 1 and b is not blocks[-1] and blocks[blocks.index(b) + 1]['type'] == 't' and '\n' in blocks[blocks.index(b) + 1]['text'])):
            out[-1]['text'] += '\n' + b['text']; continue
        out.append(b)
    return out

def strip_header(lines):
    cut = None
    for ln in lines:
        if ln['y'] > 1000: break
        if re.search(r'Approved|Date:', ln['t']): cut = ln['y'] + 40
    if cut is None: cut = 680
    return [l for l in lines if l['y'] > cut]

def main(outline_path, d=None):
    """Outline format: {"org", "start", "sources": {"key": {"dir", "skip": [], "last_page"}},
    "sections": [{"title", "src", "restricted"?, "subs": [{"title", "page", "end"?, "date"?, "header_cut"?}]}]}.
    A subsection runs to the page before the next subsection from the same scan, unless "end" is given."""
    o = json.load(open(outline_path))
    if 'sources' not in o:  # older single-scan outline
        o['sources'] = {'a': {'dir': d, 'skip': o.get('skip_pages', []), 'last_page': o.get('last_page')}}
        for s_ in o['sections']: s_['src'] = 'a'
    starts = {}
    for s_ in o['sections']:
        for u in s_['subs']: starts.setdefault(s_['src'], []).append(u['page'])
    secs = []
    for s_ in o['sections']:
        src = o['sources'][s_['src']]
        pages_sorted = sorted(starts[s_['src']])
        subs = []
        for u in s_['subs']:
            nxt = [p for p in pages_sorted if p > u['page']]
            end = u.get('end') or (nxt[0] - 1 if nxt else src['last_page'])
            lines = []
            for p in range(u['page'], end + 1):
                if p in set(src.get('skip', [])): continue
                pl = page_lines(src['dir'], p)
                if p == u['page']:
                    pl = [l for l in pl if l['y'] > u['header_cut']] if 'header_cut' in u else strip_header(pl)
                lines += [{**l, 'page': p} for l in pl]
            subs.append({'id': uid(), 'title': u['title'], 'by': u.get('by', ''), 'date': u.get('date', '2017-12-11'), 'blocks': parse_sub(lines, u.get('marker_x', 380)), **({'restricted': True} if u.get('restricted') else {})})
        sec = {'id': uid(), 'title': s_['title'], 'subs': subs}
        if s_.get('restricted'): sec['restricted'] = True
        secs.append(sec)
    meta = {'org': o['org'], 'doc': o.get('doc', 'SOP'), 'start': o['start'], 'layout': 'classic', 'accent': '#0f3a44', 'appr': True, 'logoSet': 1}
    json.dump({'meta': meta, 'secs': secs, 'refs': [], 'memos': []}, sys.stdout, ensure_ascii=False, indent=1)

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
