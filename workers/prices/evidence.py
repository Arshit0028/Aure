"""Attach evidence only when the printed table defines an unambiguous group."""
import re
from extract import normalized, source


def words_in(line):
    return ' '.join(w[4] for w in line)


def add_unpriced_options(page, lines, rows):
    """Havells electrical variants sit beside priced manual versions."""
    active = False
    code_set = {(r['display'], r['source']['bbox'][1]) for r in rows}
    for n, line in enumerate(lines, 1):
        raw = words_in(line)
        if re.search(r'\bMANUAL\b.*\bELECTRICAL', raw, re.I):
            active = True
        if not active:
            continue
        refs = [w for w in line if re.fullmatch(r'IHA[A-Z0-9$#*]+', w[4])]
        if len(refs) != 4 or not all('$' in w[4] for w in refs[2:]):
            continue
        for w in refs[2:]:
            if (w[4], w[1]) in code_set:
                continue
            rows.append(dict(display=w[4], code=normalized(w[4]), category='ACB',
                             attributes={}, price=dict(type='NOT_PRICED', basis=None, paise=None),
                             pack=None, stock=None, source=dict(source(page, [w]), line=n, method='text'),
                             flags=['Electrical option · no printed price']))


def attach_headers(make, lines, rows):
    labels = [words_in(line) for line in lines]
    boundaries = [i for i, s in enumerate(labels) if re.search(r'\bBreaking Capacity\b', s, re.I)]
    for r in rows:
        src = r['source']
        index = src['line'] - 1
        raw = labels[index]
        line = lines[index]
        word = next((w for w in line if w[4] == r['display']), None)
        if not word:
            continue
        attrs = r['attributes']
        x = word[0]
        if make == 'Havells' and r['display'].startswith('IHA'):
            head = next((i for i in range(index-1, -1, -1)
                         if re.search(r'^[1-4]\s+Pole\s+ACB\b', labels[i], re.I)), None)
            if head is not None:
                attrs['poles'] = int(labels[head][0])
                src['headingLine'] = head+1
                r['description'] = labels[head]
                r['series'] = labels[0]
            refs = [w for w in line if re.fullmatch(r'IHA[A-Z0-9$#*]+', w[4])]
            if len(refs) == 4 and word in refs and any('MANUAL' in t and 'ELECTRICAL' in t
                                                       for t in labels[max(0,index-20):index]):
                pos = refs.index(word)
                attrs['type'] = 'Manual' if pos < 2 else 'Electrical'
                attrs['mounting'] = 'Fixed' if pos % 2 == 0 else 'Drawout'
        elif make == 'Schneider' and r['category'] == 'MCCB':
            start = max((n for n in boundaries if n < index), default=None)
            if start is None:
                continue
            end = min((n for n in boundaries if n > index), default=len(lines))
            cols = [(w[0], w[4]) for w in lines[start] if w[4] in ('Three', 'Four') and abs(w[0]-x) < 25]
            if len(cols) == 1:
                attrs['poles'] = {'Three': 3, 'Four': 4}[cols[0][1]]
                src['headingLine'] = start+1
            # The capacity is vertically centred, sometimes below the first item.
            capacities = [(n, w[4][:-2]) for n in range(start, end) for w in lines[n]
                          if w[0] < x and re.fullmatch(r'\d+(?:\.\d+)?kA', w[4], re.I)]
            if len(capacities) == 1:
                attrs['kA'] = float(capacities[0][1])
                src['capacityLine'] = capacities[0][0]+1
            if labels[0].startswith('EasyPact'):
                r['series'] = labels[0].split(' Moulded')[0]
        elif make == 'ABB' and r['category'] == 'Installation contactor':
            kind = attrs.get('type')
            if kind:
                r['description'] = kind
                before = [w for w in line if 0 < x-w[0] < 105]
                if before and before[-1][4] == kind and len(before) > 1:
                    voltage = ' '.join(w[4] for w in before[:-1] if w[0] >= before[-1][0]-42)
                    if re.fullmatch(r'\d+(?:\s*\.\.\.\s*\d+)?', voltage) and 'voltage' in ' '.join(labels[:16]):
                        attrs['voltage'] = voltage
        elif make == 'Siemens' and r['category'] == 'MCB':
            for n in range(index, -1, -1):
                m = re.match(r'^[1-4]P,\s+(\d+(?:/\d+)?V)\b', labels[n])
                if m:
                    attrs['voltage'] = m[1]
                    src['headingLine'] = n+1
                    break
        elif make == 'Siemens' and r['display'].startswith(('3RT', '3TF')):
            heading = next((n for n in range(index-1,-1,-1)
                            if re.match(r'^(?:Vacuum|Power) Contactors\b', labels[n])), None)
            if heading is None:
                continue
            src['headingLine'] = heading+1
            r.update(category='Contactor', description=labels[heading])
            # Find the current column by its own header, never by the suffix
            # of a reference or a nearby motor kW/pack column.
            for n in range(index-1, heading, -1):
                header = lines[n]
                current = next((w for w in header if w[4].lower() == 'current'), None)
                if current is None or not re.search(r'(?:Rated current|Operational Current)', labels[n]):
                    continue
                centre = (current[0]+current[2])/2
                if 'Operational Current' in labels[n]:
                    start = next((w[0] for w in header if w[4] == 'AC-3'), None)
                    if start is None:
                        continue
                    centre = (start+current[2])/2
                values = [(j, w[4]) for j in range(max(n+1, index-1), min(index+2, len(lines)))
                          for w in lines[j] if abs((w[0]+w[2])/2-centre) < 17 and
                          abs(w[1]-word[1]) < 8 and re.fullmatch(r'\d+(?:\.\d+)?', w[4])]
                if len(values) == 1:
                    attrs['rating'] = float(values[0][1])
                    src['ratingLine'] = values[0][0]+1
                break
            ranges = re.findall(r'\b\d+…\d+\b', raw)
            if len(ranges) == 1 and 'control supply voltage' in ' '.join(labels[heading:index]):
                attrs['voltage'] = ranges[0]
