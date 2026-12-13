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
    rows = list(csv.DictReader(open(f'{d}/pg-{p:02d}.tsv', encoding='utf-8'), delimiter='\t', quoting=csv.QUOTE_NONE))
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

def parse_sub(lines):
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
        if x < 340 and re.match(r'^[\s.]*\d', t):
            m = NUM.match(t)
            if m: add_block('p', clean(m.group(1))); continue
        mk = MARK.match(t) if x >= 380 else None
        if mk:
            if cur is None or cur['type'] == 'h': add_block('t', '')
            k = kind_of(mk.group(1), stack)
            depth = next((i for i, e in enumerate(stack) if e[0] == k), len(stack))
            stack = stack[:depth]
            item = {'id': uid(), 'text': clean(mk.group(2)), 'items': []}
            (stack[-1][1]['items'] if stack else cur['items']).append(item)
            stack.append((k, item, x, mk.group(1))); continue
        if big and caps_heading(t):
            add_block('h', t); continue
        item_text_x = stack[0][2] + 60 if stack else None
        starts_new = cur is None or (big and (not stack or x < item_text_x - 25)) or (big and cur['type'] == 't' and not stack and x < 400 and looks_heading(t))
        if starts_new:
            add_block('h' if looks_heading(t) and (big or cur is None) else 't', t); continue
        if cur['type'] == 'h':
            add_block('t', t); continue
        target = stack[-1][1] if stack else cur
        sep = '' if target['text'].endswith('-') else ' '   # keep hyphens: "on-" + "duty" -> "on-duty"
        target['text'] = (target['text'] + sep + t).strip()
    return [b for b in blocks if b['text'] or b['items']]

def strip_header(lines):
    cut = None
    for ln in lines:
        if ln['y'] > 1000: break
        if re.search(r'Approved|Date:', ln['t']): cut = ln['y'] + 40
    if cut is None: cut = 680
    return [l for l in lines if l['y'] > cut]

def main(outline_path, d):
    o = json.load(open(outline_path))
    starts = [(u['page'], si, ui) for si, s in enumerate(o['sections']) for ui, u in enumerate(s['subs'])]
    last_page = o.get('last_page')
    skip = set(o.get('skip_pages', []))
    secs = []
    for si, s in enumerate(o['sections']):
        subs = []
        for ui, u in enumerate(s['subs']):
            k = next(i for i, st in enumerate(starts) if st[1:] == (si, ui))
            end = starts[k + 1][0] - 1 if k + 1 < len(starts) else last_page
            lines = []
            for p in range(u['page'], end + 1):
                if p in skip: continue
                pl = page_lines(d, p)
                if p == u['page']: pl = strip_header(pl)
                lines += [{**l, 'page': p} for l in pl]
            subs.append({'id': uid(), 'title': u['title'], 'by': u.get('by', ''), 'date': u.get('date', ''), 'blocks': parse_sub(lines)})
        secs.append({'id': uid(), 'title': s['title'], 'subs': subs})
    meta = {'org': o['org'], 'doc': 'SOP', 'start': o['start'], 'layout': 'classic', 'accent': '#0f3a44', 'appr': True, 'logoSet': 1}
    json.dump({'meta': meta, 'secs': secs, 'refs': [], 'memos': []}, sys.stdout, ensure_ascii=False, indent=1)

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
