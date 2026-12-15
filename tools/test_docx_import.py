#!/usr/bin/env python3
"""Round-trip test for "New document -> Start from: a Word document (.docx)".

Takes a known-good PACT document (.json, for example a converted SOP; default: the built-in
sample), writes it out as three kinds of Word file (Word headings + automatic numbering,
typed numbers and tab indents, one outline-numbered list), imports each one with PACT's
own importer in a browser, and compares structure and text subsection by subsection.

  pip install python-docx playwright pillow && playwright install chromium
  python3 tools/test_docx_import.py [known.json]

Differences in a handful of subsections are normal when the known answer itself has typed
markers inside text blocks (common in scanned SOPs); the report shows each one.
"""
import json, re, sys, os, base64, tempfile
# Build two Word test files from the converted SOP JSON (a known answer for the importer).
from docx import Document
from docx.shared import Pt, Inches
from docx.oxml.ns import qn
from docx.oxml import OxmlElement
from docx.enum.text import WD_BREAK

def setup(content):
    global c, lab
    c = content
    lab.clear(); n = 0
    for s in c['secs']:
        if not s.get('pre'): n += 1
        for ui, u in enumerate(s['subs']):
            sl = u['title'] if s.get('pre') else f'{n}.{ui+1}'; lab[u['id']] = sl; pn = 0
            for b in u['blocks']:
                if b['type'] == 'p': pn += 1; lab[b['id']] = f'{sl} ¶{pn}' if s.get('pre') else f'{sl}.{pn}'
ROMAN = lambda n: ['','I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII','XIII','XIV','XV','XVI','XVII','XVIII','XIX','XX'][n]
lab = {}
c = None
def plain_tokens(t):
    t = re.sub(r'\[#=(\w+)\]', lambda m: lab.get(m.group(1), ''), t)
    t = re.sub(r'\[@([\w.\-]+)\]', r'(\1)', t)
    return t
def add_runs(p, text):
    text = plain_tokens(text)
    # **bold**, __underline__, *italic*
    for part in re.split(r'(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*)', text):
        if not part: continue
        if part.startswith('**'): r = p.add_run(part[2:-2]); r.bold = True
        elif part.startswith('__'): r = p.add_run(part[2:-2]); r.underline = True
        elif part.startswith('*') and len(part) > 2: r = p.add_run(part[1:-1]); r.italic = True
        else:
            lines = part.split('\n')
            for i, ln in enumerate(lines):
                r = p.add_run(ln)
                if i < len(lines) - 1: r.add_break()
def numbering(doc, mode='auto'):
    # one multi-level list: lvl0 paragraphs "%1.%2.%3"-style is unusual; real SOPs usually
    # number paragraphs 1, 2, 3 within a subsection with Word lists, letters below.
    part = doc.part.numbering_part
    root = part.element
    fmts = [('decimal', '%1.'), ('upperLetter', '%2.'), ('decimal', '%3.'), ('lowerLetter', '%4.'), ('lowerRoman', '%5.'), ('decimal', '(%6)')] if mode == 'auto' else [('decimal', '%1.'), ('decimal', '%1.%2'), ('decimal', '%1.%2.%3'), ('decimal', '%1.%2.%3.%4'), ('decimal', '%1.%2.%3.%4.%5'), ('decimal', '%1.%2.%3.%4.%5.%6'), ('decimal', '%1.%2.%3.%4.%5.%6.%7')]
    an = OxmlElement('w:abstractNum'); an.set(qn('w:abstractNumId'), '90')
    for i, (f, t) in enumerate(fmts):
        lvl = OxmlElement('w:lvl'); lvl.set(qn('w:ilvl'), str(i))
        for tag, val in (('w:start', '1'), ('w:numFmt', f), ('w:lvlText', t)):
            e = OxmlElement(tag); e.set(qn('w:val'), val); lvl.append(e)
        ppr = OxmlElement('w:pPr'); ind = OxmlElement('w:ind'); ind.set(qn('w:left'), str(720 + 360 * i)); ind.set(qn('w:hanging'), '360'); ppr.append(ind); lvl.append(ppr)
        an.append(lvl)
    root.insert(0, an)
    return root
def new_num(root):
    # a fresh numbering instance per subsection so paragraph numbers restart at 1
    ids = [int(x.get(qn('w:numId'))) for x in root.findall(qn('w:num'))]
    nid = max(ids + [100]) + 1
    num = OxmlElement('w:num'); num.set(qn('w:numId'), str(nid)); a = OxmlElement('w:abstractNumId'); a.set(qn('w:val'), '90'); num.append(a)
    ov = OxmlElement('w:lvlOverride'); ov.set(qn('w:ilvl'), '0'); so = OxmlElement('w:startOverride'); so.set(qn('w:val'), '1'); ov.append(so); num.append(ov)
    root.append(num); return nid
def set_num(p, nid, ilvl):
    ppr = p._p.get_or_add_pPr(); np_ = OxmlElement('w:numPr')
    a = OxmlElement('w:ilvl'); a.set(qn('w:val'), str(ilvl)); b = OxmlElement('w:numId'); b.set(qn('w:val'), str(nid)); np_.append(a); np_.append(b); ppr.append(np_)
def indent(p, inches): p.paragraph_format.left_indent = Inches(inches)
def build(mode, out):
    global START
    doc = Document()
    doc.styles['Normal'].font.name = 'Arial'; doc.styles['Normal'].font.size = Pt(11)
    sec = doc.sections[0]
    sec.header.paragraphs[0].text = 'Bernalillo County Emergency Communications · Standard Operating Procedures'
    sec.footer.paragraphs[0].text = 'Page X of Y · Effective 12/11/2017'
    root = numbering(doc, mode) if mode in ('auto', 'outline') else None
    OUT = None
    if mode == 'outline':
        OUT = new_num(root)
    # cover page
    doc.add_paragraph('STANDARD OPERATING PROCEDURES', style='Title')
    doc.add_paragraph('Bernalillo County Emergency Communications Center')
    doc.add_paragraph('Effective December 11, 2017')
    doc.add_picture(LOGO, width=Inches(1))
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    n = 0
    for s in c['secs']:
        if s.get('pre'):
            for u in s['subs']:
                (doc.add_heading(u['title'], 1) if mode == 'auto' else doc.add_paragraph().add_run(u['title'].upper()).__setattr__('bold', True) if mode == 'outline' else doc.add_paragraph().add_run(u['title'].upper()).__setattr__('bold', True))
                nid = new_num(root) if mode in ('auto', 'outline') else None
                for b in u['blocks']:
                    if b['text'].strip(): p = doc.add_paragraph(); add_runs(p, b['text'])
                    for i, it in enumerate(b.get('items', [])):
                        p = doc.add_paragraph()
                        if mode in ('auto', 'outline'): set_num(p, nid, 1 if mode == 'auto' else 3); add_runs(p, it['text'])
                        else: indent(p, 1.0); add_runs(p, chr(65 + i) + '.\t' + it['text'])
            continue
        n += 1
        title = f'Section {ROMAN(n + START - 1)} – {s["title"]}'
        if mode == 'outline':
            p = doc.add_paragraph(); set_num(p, OUT, 0); r = p.add_run(s['title'].upper()); r.bold = True
            for u in s['subs']:
                p = doc.add_paragraph(); set_num(p, OUT, 1); r = p.add_run(u['title']); r.bold = True
                def oitems(arr, d):
                    for it in arr:
                        p = doc.add_paragraph(); set_num(p, OUT, 3 + d); add_runs(p, it['text']); oitems(it.get('items', []), d + 1)
                for b in u['blocks']:
                    if b['type'] == 'p': p = doc.add_paragraph(); set_num(p, OUT, 2); add_runs(p, b['text'])
                    elif b['type'] == 'h': r = doc.add_paragraph().add_run(plain_tokens(b['text']).replace('*', '')); r.bold = True
                    elif b['text'].strip(): p = doc.add_paragraph(); add_runs(p, b['text'])
                    oitems(b.get('items', []), 0)
            continue
        if mode == 'auto': doc.add_heading(title, 1)
        else: r = doc.add_paragraph().add_run(title.upper()); r.bold = True; r.font.size = Pt(14)
        for ui, u in enumerate(s['subs']):
            st = f'{n + START - 1}.{ui+1} {u["title"]}'
            if mode == 'auto': doc.add_heading(st, 2)
            else: r = doc.add_paragraph().add_run(st); r.bold = True
            nid = new_num(root) if mode == 'auto' else None
            pn = 0
            def items(arr, d, pref):
                for i, it in enumerate(arr):
                    p = doc.add_paragraph()
                    if mode == 'auto': set_num(p, nid, d + 1); add_runs(p, it['text'])
                    else:
                        k = d % 3; mk = (chr(65 + i) if k == 0 else str(i + 1) if k == 1 else chr(97 + i)) + '.'
                        indent(p, 0.5 + 0.5 * (d + 1)); add_runs(p, mk + '\t' + it['text'])
                    items(it.get('items', []), d + 1, pref)
            for b in u['blocks']:
                if b['type'] == 'h':
                    if mode == 'auto': doc.add_heading(plain_tokens(b['text']).replace('*', ''), 3)
                    else: r = doc.add_paragraph().add_run(plain_tokens(b['text']).replace('*', '')); r.bold = True; r.italic = True
                elif b['type'] == 't':
                    p = doc.add_paragraph(); add_runs(p, b['text'])
                else:
                    pn += 1; p = doc.add_paragraph()
                    if mode == 'auto': set_num(p, nid, 0); add_runs(p, b['text'])
                    else: indent(p, 0); add_runs(p, f'{n + START - 1}.{ui+1}.{pn}\t' + b['text'])
                items(b.get('items', []), 0, '') if b['type'] != 'h' else None
            if n == 2 and ui == 0:
                t = doc.add_table(rows=3, cols=2); t.style = 'Table Grid'
                for ri, row in enumerate([('Form', 'Where'), ('Overtime slip', 'Supervisor desk'), ('Leave request', 'Kronos')]):
                    for ci, v in enumerate(row): t.cell(ri, ci).text = v
    doc.add_paragraph('Approved: ____________________  Director')
    doc.save(out)
from playwright.sync_api import sync_playwright
def norm(t):
    t = re.sub(r'\[#=(\w+)\]', lambda m: lab.get(m.group(1), ''), t); t = re.sub(r'\[@([\w.\-]+)\]', r'(\1)', t)
    return re.sub(r'\s+', ' ', t.replace('**', '').replace('__', '').replace('*', '')).strip()
def flat(u):
    out = []
    def it(arr, d):
        for x in arr: out.append(('item', d, norm(x['text']))); it(x.get('items', []), d + 1)
    for b in u['blocks']:
        if not norm(b['text']) and b['type'] != 'p' and not b.get('items'): continue
        if norm(b['text']) or b['type'] == 'p': out.append((b['type'], 0, norm(b['text'])))
        it(b.get('items', []), 0)
    return out
def subs_of(c): return [(s.get('pre', False), norm(s['title']) if not s.get('pre') else 'PRE', norm(u['title']), flat(u)) for s in c['secs'] for u in s['subs']]
APP = 'file://' + os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'public', 'index.html'))
with sync_playwright() as p:
    chrome = '/usr/bin/google-chrome' if os.path.exists('/usr/bin/google-chrome') else None
    b = p.chromium.launch(executable_path=chrome, args=['--no-sandbox']); P = b.new_page()
    P.goto(APP); P.wait_for_selector('#outline')
    exp = json.load(open(sys.argv[1])) if len(sys.argv) > 1 else P.evaluate('sampleContent()')
    START = int((exp.get('meta') or {}).get('start') or 1)
    setup(exp)
    tmp = tempfile.mkdtemp(); LOGO = os.path.join(tmp, 'logo.png')
    from PIL import Image; Image.new('RGB', (40, 40), (40, 89, 82)).save(LOGO)
    files = []
    for mode, name in (('auto', 'Word headings and numbering'), ('typed', 'typed numbers'), ('outline', 'outline numbering')):
        f = os.path.join(tmp, f'{name}.docx'); build(mode, f); files.append(f)
    E = subs_of(exp)
    print('Note: the test adds one table to the first subsection of the second section, so that subsection shows one extra text block in the first two files.')
    for f in files:
        data = base64.b64encode(open(f, 'rb').read()).decode()
        r = P.evaluate("async ([d,n])=>{const u=Uint8Array.from(atob(d),c=>c.charCodeAt(0));return await window.pactImportDocx(u.buffer,n)}", [data, f.split('/')[-1]])
        A = subs_of(r['content'])
        print(f"\n== {f.split('/')[-1]}: title {r['title']!r}, start {r['start']}, counts {r['counts']}, skipped {r['skip']}")
        print('subsections expected/got:', len(E), len(A))
        bad = 0
        for i, (e, a) in enumerate(zip(E, A)):
            probs = []
            if e[0] != a[0]: probs.append(f'preamble {e[0]} vs {a[0]}')
            if e[1].lower() != a[1].lower(): probs.append(f'section {e[1]!r} vs {a[1]!r}')
            if e[2].lower() != a[2].lower(): probs.append(f'title {e[2]!r} vs {a[2]!r}')
            et = [(k, d) for k, d, _ in e[3]]; at = [(k, d) for k, d, _ in a[3]]
            if et != at: probs.append(f'structure {len(et)} vs {len(at)}; first diff at {next((j for j,(x,y) in enumerate(zip(et,at)) if x!=y), min(len(et),len(at)))}: {et[next((j for j,(x,y) in enumerate(zip(et,at)) if x!=y), min(len(et),len(at))-1):][:3]} vs {at[next((j for j,(x,y) in enumerate(zip(et,at)) if x!=y), min(len(et),len(at))-1):][:3]}')
            else:
                tx = [j for j, (x, y) in enumerate(zip(e[3], a[3])) if x[2] != y[2]]
                if tx: probs.append(f'text differs in {len(tx)} blocks, e.g. {e[3][tx[0]][2][:70]!r} vs {a[3][tx[0]][2][:70]!r}')
            if probs:
                bad += 1
                if bad <= 8: print(f'  [{i}] {e[2]}: ' + ' | '.join(probs))
        print(f'subsections with any difference: {bad} of {len(E)}')
    b.close()
