"""Page-local price evidence. A candidate is never permission to publish."""
import re
from collections import Counter
from math import isfinite
from statistics import median

from extract import money, normalized, siemens, source
from vendors import pairs, patterns
from evidence import attach_headers, add_unpriced_options
from vision import decode_price, read_table

FIELDS = ('description', 'series', 'unit', 'gstNote', 'footnote')
ATTRS = ('rating', 'poles', 'kA', 'voltage', 'type', 'curve')
LABELS = {
    'catalogue': 'display', 'catalog': 'display', 'cat': 'display', 'sku': 'display',
    'part': 'display', 'reference': 'display', 'ref': 'display', 'code': 'display',
    'itemcode': 'display', 'catno': 'display', 'model': 'display',
    'rating': 'rating', 'amps': 'rating', 'amp': 'rating', 'a': 'rating',
    'unit': 'unit', 'uom': 'unit', 'poles': 'poles', 'pole': 'poles',
    'ka': 'kA', 'voltage': 'voltage', 'v': 'voltage', 'type': 'type',
    'curve': 'curve', 'series': 'series', 'category': 'category', 'gst': 'gstNote',
    'description': 'description', 'product': 'description', 'particulars': 'description',
    'mrp': 'MRP', 'lp': 'LP', 'price': 'price',
}
POLE = re.compile(r'([1-9])\s*P(?:OLE)?S?\b', re.I)
HEADING = re.compile(r'^(category|series|type|voltage|rating|poles|kA|unit)\s*[:=-]\s*(.+)', re.I)
NOTE = re.compile(r'^(?:[*†]|notes?\b|footnotes?\b|To replace\b)|\bGST\b', re.I)


def visual_lines(words):
    groups = []
    for w in sorted(words, key=lambda w: ((w[1]+w[3])/2, w[0])):
        mid = (w[1]+w[3])/2
        if not groups or mid - groups[-1][0] > 2.8:
            groups.append((mid, []))
        groups[-1][1].append(w)
    return [sorted(g, key=lambda w: w[0]) for _, g in groups]


def text(words):
    return ' '.join(w[4] for w in words)


def parse_header(words, previous):
    columns = []
    for w in words:
        label = LABELS.get(re.sub('[^a-z0-9]', '', w[4].lower()))
        pole = POLE.fullmatch(w[4])
        if pole:
            columns.append((w[0], 'cell', pole[1], None))
        elif label in ('MRP', 'LP', 'price'):
            basis = label if label != 'price' else None
            if columns and columns[-1][1] == 'cell' and not columns[-1][3]:
                columns[-1] = (*columns[-1][:3], basis)
            elif basis or not columns or columns[-1][1] != 'cell':
                columns.append((w[0], 'cell', None, basis))
        elif label and (not columns or columns[-1][1] != label):
            columns.append((w[0], label, None, None))
    if not any(c[1] in ('display', 'rating', 'description') for c in columns):
        return None
    if not any(c[1] == 'cell' for c in columns):
        return None
    if any(re.fullmatch(r'\d[\d,]*[.]?(?:-|\d+)?', w[4]) for w in words):
        return None
    # A merged price label above several pole headings applies to all of them.
    bases = set(re.findall(r'\b(?:MRP|LP)\b', text(previous), re.I))
    basis = bases.pop().upper() if len(bases) == 1 else None
    return [(x, k, pole, b or basis) for x, k, pole, b in columns]


def candidate(page, line, words, fields, part, printed, basis, pole):
    kind, value = money(printed)
    if re.fullmatch(r'refer (?:other )?price ?list', printed, re.I):
        kind = 'REFER_OTHER_PRICELIST'
    attrs = {k: fields[k] for k in ATTRS if fields.get(k)}
    if pole:
        attrs['poles'] = pole
    evidence = dict(source(page, words), line=line, printed=printed, method='text')
    return dict(display=part, code=normalized(part), category=fields.get('category', ''),
                attributes=attrs, price=dict(type=kind, paise=value, basis=basis),
                pack=None, stock=None, source=evidence, flags=[],
                **{k: fields.get(k, '') for k in FIELDS})


def grid(page, lines):
    """Parse explicit column headings, including repeated part / price pairs."""
    columns, context, rows, problems = None, {}, [], []
    notes = []
    for line, words in enumerate(lines, 1):
        raw = text(words)
        header = parse_header(words, lines[line-2] if line > 1 else [])
        if header:
            columns = header
            continue
        heading = HEADING.match(raw)
        if heading:
            context[LABELS[heading[1].lower()]] = heading[2]
            continue
        if NOTE.search(raw):
            notes.append((line, raw))
            continue
        if not columns:
            continue
        buckets = [[] for _ in columns]
        for word in words:
            # Right-aligned amounts may begin a little before their label.
            eligible = [i for i, c in enumerate(columns) if c[0] <= word[0]+8]
            buckets[eligible[-1] if eligible else 0].append(word)
        fields = dict(context)
        cells, part = [], ''
        for (_, field, pole, basis), group in zip(columns, buckets):
            value = text(group)
            if field == 'cell':
                if not part and len(group) >= 2 and re.search('[A-Za-z]', group[0][4]) and (money(group[-1][4])[1] or group[-1][4] in ('-', '–', 'POR')):
                    cells.append((group[0][4], text(group[1:]), basis, pole))
                else:
                    cells.append((part, value, basis, pole))
            elif field == 'display':
                part = value
            elif value:
                fields[field] = value
                if field in ('category', 'series', 'unit', 'type'):
                    context[field] = value
        if not part and not fields.get('rating') and not any(c[0] for c in cells):
            if any(ch.isdigit() for ch in raw):
                problems.append(f'Line {line} · no aligned item')
            continue
        for ref, value, basis, pole in cells:
            row = candidate(page, line, words, fields, ref, value, basis, pole)
            if len(cells) > 1:
                row['source']['matrix'] = True
            rows.append(row)
    return rows, notes, problems


def text_rows(page, make, lines):
    rows, notes, problems = grid(page, lines)
    # Keep the vendor-specific readers for multi-block and specialised layouts.
    known = siemens(page) if make == 'Siemens' else pairs(page, make) if make in patterns else []
    if make == 'Havells':
        add_unpriced_options(page, lines, known)
    for r in known:
        y = r['source']['bbox'][1]
        anchors = [(abs(w[1]-y), i) for i, group in enumerate(lines, 1)
                   for w in group if r['display'].startswith(w[4]) and abs(w[1]-y)<5]
        line = min(anchors)[1] if anchors else min(range(len(lines)), key=lambda i: abs(lines[i][0][1]-y)) + 1
        r['source'].update(line=line, method='text')
    # Specialised readers own their printed rows. Never append a generic reading
    # of the remaining schematic symbols, pack sizes or neighbouring prices.
    occupied = {r['source']['line'] for r in known}
    extra = []
    for row in rows:
        if row['source']['line'] in occupied:
            continue
        if make in patterns or make == 'Siemens':
            part = row['display']
            if not re.fullmatch(r'(?=.{4,})(?=.*[0-9])[A-Za-z0-9$*#./_-]+', part):
                continue
            if row['source']['printed'] and row['price']['type']=='NOT_PRICED':
                continue
        extra.append(row)
    rows = known + extra
    for r in rows:
        line = r['source']['line']
        # Preserve the printed note and its line for checking its scope.
        for key, gst in [('gstNote', True), ('footnote', False)]:
            relevant = [(n, s) for n, s in notes if bool(re.search(r'\bGST\b', s, re.I)) == gst]
            if relevant:
                r[key] = '\n'.join(s for n, s in relevant)
                r['source'][key+'Lines'] = [n for n, s in relevant]
                if len(relevant) > 1 or not gst:
                    r['flags'].append('Check note scope')
        raw = text(lines[line-1])
        # A suffix such as -6A in a contactor reference is not its rated current.
        if make == 'Siemens':
            raw = ''
        else:
            raw = raw.replace(r['display'], ' ') if r['display'] else raw
        for k in FIELDS:
            r.setdefault(k, '')
        for key, pattern in [('voltage', r'\b(\d+(?:\.\d+)?)\s*V\b'),
                             ('rating', r'\b(\d+(?:\.\d+)?)\s*A\b'),
                             ('kA', r'\b(\d+(?:\.\d+)?)\s*kA\b'),
                             ('poles', POLE.pattern)]:
            matches = set(re.findall(pattern, raw, re.I))
            if len(matches) == 1:
                r['attributes'].setdefault(key, matches.pop())
    attach_headers(make, lines, rows)
    if known:
        # A schematic may contain contact numbers on intermediate baselines.
        # Only count unaligned price tokens as missed price rows.
        problems = [t for t in problems if 'no aligned item' not in t]
    return rows, problems


def ocr_candidate(obj, size):
    if not isinstance(obj, dict):
        raise ValueError()
    box = obj['bbox']
    if not isinstance(box, list) or len(box) != 4 or not all(
            type(v) in (int, float) and 0 <= v <= 1000 for v in box):
        raise ValueError()
    if not (box[0] < box[2] and box[1] < box[3]):
        raise ValueError()
    def field(k):
        v = obj.get(k) or ''
        if not isinstance(v, str) or len(v) > 2000:
            raise ValueError()
        return v.strip()
    raw, part = field('raw'), field('display')
    if not raw or (part and part not in raw):
        raise ValueError()
    attrs = obj.get('attributes', {})
    if not isinstance(attrs, dict):
        raise ValueError()
    attrs = {k: v for k, v in attrs.items() if k in ATTRS and
             ((isinstance(v, str) and 0 < len(v) < 100) or (type(v) in (float, int) and isfinite(v)))}
    price = decode_price(obj['price'])
    printed = obj['price']['printed']
    if price['paise'] and not re.search(r'(?<![\d.,])'+re.escape(printed)+r'(?![\d.,])', raw):
        raise ValueError()
    return dict(display=part, code=normalized(part), category=field('category'), attributes=attrs,
                price=price, pack=None, stock=None, flags=['OCR · check image'],
                source=dict(raw=raw, printed=printed, size=size, method='ocr',
                            bbox=[v*size[i%2]/1000 for i, v in enumerate(box)]),
                **{k: field(k) for k in FIELDS})


def read_candidates(page, make, lines, image, reader=read_table):
    rows, issues = text_rows(page, make, lines) if lines else ([], [])
    text_lines = {r['source']['line'] for r in rows}
    for number, words in enumerate(lines, 1):
        if number not in text_lines and any(re.fullmatch(r'\d[\d,]*\.(?:-|\d\d)|POR|\d{1,3}(?:,\d{3})+', w[4]) for w in words):
            issues.append(f'Line {number} · check unmatched amount')
    scan = not lines or '\ufffd' in page.get_text() or any(
        (box[2]-box[0])*(box[3]-box[1]) > page.rect.get_area()*.35
        for box in (image['bbox'] for image in page.get_image_info()))
    needs_help = scan or issues or any(not r['code'] or not r['price']['paise']
                                     or not r['price']['basis'] for r in rows)
    if not rows and re.search(
            r'\b(?:MRP|LP|catalogue|reference|rating|ordering code|cat no|unit price)\b', page.get_text(), re.I):
        needs_help = True
    seen, status = reader(image) if needs_help else ([], 'text')
    size = list(page.rect)[2:]
    additions = []
    for i, item in enumerate(seen, 1):
        try:
            candidate_row = ocr_candidate(item, size)
            additions.append(candidate_row)
        except (KeyError, ValueError, TypeError, OverflowError):
            issues.append(f'OCR row {i} · invalid price or evidence')
    additions.sort(key=lambda r: (r['source']['bbox'][1], r['source']['bbox'][0]))
    last_y, line = None, 0
    for other in additions:
        src = other['source']
        y = src['bbox'][1]
        if last_y is None or y - last_y > 3:
            last_y, line = y, line+1
        src.update(line=line, page=page.number+1)
        matched = [r for r in rows if r['source']['method'] == 'text' and other['code']
                   and r['code'] == other['code'] and abs(r['source']['bbox'][1]-y) < 12]
        if matched:
            if not any(r['price'] == other['price'] for r in matched):
                for r in matched:
                    r['flags'].append('OCR disagrees · compare image')
            continue
        rows.append(other)
    if scan and (status != 'read' or not rows):
        issues.append('Image page · no reliable OCR result')
    elif not rows and needs_help and status != 'read':
        issues.append('No matching rows · inspect page')
    if scan and not rows and status == 'read':
        status = 'empty'
    prices = [r['price']['paise'] for r in rows if r['price']['paise']]
    typical = median(prices) if len(prices) >= 3 else None
    counts = Counter(r['code'] for r in rows if r['code'])
    for r in rows:
        flags, value = r['flags'], r['price']['paise']
        if not value or not r['price']['basis']:
            flags.append('Missing price or basis')
        elif value < 100 or (typical and (value > typical*10 or value*10 < typical)):
            flags.append('Unusual price')
        if not r['code']:
            flags.append('Missing part number')
        elif counts[r['code']] > 1:
            flags.append('duplicate')
        if not r['category'] or r['category'] == 'Other':
            flags.append('Check category')
        r.update(status='review', confidence='uncertain' if flags else 'text')
    return sorted(rows, key=lambda r: r['source']['bbox'][1]), issues, status, len(seen)
