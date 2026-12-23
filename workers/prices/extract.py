import re
from collections import Counter
import fitz


def normalized(code):
    return re.sub(r'[\s.^-]', '', re.sub(r'(?:\d\)|@|¹⁾)$', '', code.strip())).upper()


def money(raw):
    value = raw.strip().removeprefix('₹').strip()
    if re.fullmatch(r'(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,2}(?:,[0-9]{2})+,[0-9]{3})(?:\.\d{2}|\.-)?', value):
        whole, _, fraction = value.replace(',','').partition('.')
        if len(whole) <= 14:
            amount = int(whole)*100 + int(fraction if fraction.isdigit() else 0)
            if 0 < amount <= 2**53 - 1:
                return 'LIST', amount
    if value.upper() in ('POR','ON REQUEST','PRICE ON REQUEST'):
        return 'PRICE_ON_REQUEST', None
    return 'NOT_PRICED', None


def source(page, words):
    box = fitz.Rect(words[0][:4])
    for w in words:
        box |= fitz.Rect(w[:4])
    return dict(page=page.number+1, bbox=list(box), size=list(page.rect)[2:],
                raw=' '.join(w[4] for w in words))


def basis_at(words, x, y):
    headers = []
    for a,b,c,d,t,*_ in words:
        label = re.sub('[^A-Z]', '', t.upper()).removesuffix('S')
        if b < y-2 and label in ('MRP','LP'):
            headers.append((abs(x-a)+y-b,label))
    return min(headers)[1] if headers else None


def siemens(page):
    words = sorted(page.get_text('words'),key=lambda w:(w[1],w[0]))
    text = page.get_text()
    stock = [s['bbox'] for b in page.get_text('dict',flags=0)['blocks']
             for l in b['lines'] for s in l['spans']
             if 'Wingdings' in s['font'] and s['text'].strip()=='n' and s['color']==15953697]
    # Spaced Siemens fuse numbers share a baseline. Keep both printed tokens.
    for index,w in enumerate(words):
        if w[4]=='3NA7':
            suffix=[t for t in words if 0<=t[0]-w[2]<8 and abs(t[1]-w[1])<2 and re.fullmatch(r'\d{3}-0RC',t[4])]
            if len(suffix)==1:
                words[index]=(*w[:2],*suffix[0][2:4],w[4]+' '+suffix[0][4],*w[5:])
    codes = [w for w in words if w[4].startswith('3NA7 ') or re.fullmatch(r'[357][A-Z]{2}[A-Z0-9.\-^]{4,}(?:@|\d\))?', w[4])]
    results = []
    for code in codes:
        x,y,_,_,cat,*_ = code
        row = sorted([w for w in words if abs(w[1]-y)<2],key=lambda w:w[0])
        right = min([w[0] for w in row if w in codes and w[0]>x]+[page.rect.width])
        tail = [w for w in row if x<w[0]<right]
        prices = [w for w in tail if re.fullmatch(r'(?:[\d,]+\.(?:-|\d\d)|POR|–|-)',w[4])]
        if not prices and not cat.startswith(('3VJ','3KL','3NA')):
            continue
        price = prices[0] if len(prices)==1 else None
        kind,paise = money(price[4]) if price else ('NOT_PRICED',None)
        if paise is None and kind=='NOT_PRICED' and re.search('refer latest Power Distribution|other price list',text,re.I):
            kind = 'REFER_OTHER_PRICELIST'
        basis = basis_at(words,price[0],y) if price else None
        flags = []
        attrs = {}
        category = 'Other'
        if re.fullmatch(r'5SL[67][1-4]\d{2}[78]RC',cat):
            category = 'MCB'
            curve = re.search(r'with ([BCD]) characteristics',text,re.I)
            poles = [w[4][0] for w in words if w[1]<=y+2 and w[0]<100 and re.fullmatch('[1-4]P,',w[4])]
            amps = [w[4] for w in row if 250<w[0]<300 and re.fullmatch(r'\d+(?:\.\d+)?',w[4])]
            if curve and poles and len(amps)==1:
                attrs = dict(poles=int(poles[-1]),rating=float(amps[0]),curve=curve[1].upper())
                if '7500A' in text:
                    attrs['kA']=7.5
                elif '15kA' in text and '40A - 63A: 10kA' in text:
                    attrs['kA']=10 if 40<=attrs['rating']<=63 else 15
                if str(attrs['poles'])!=cat[4] or 'kA' not in attrs:
                    flags.append('header')
            else:
                flags.append('rating or group')
        elif cat.startswith('5SV'):
            category='RCCB'
            lines = [' '.join(w[4] for w in sorted(words,key=lambda a:a[0]) if abs(w[1]-v[1])<2)
                     for v in words if v[1]<y and v[4] in ('Type','Pole')]
            types = re.findall(r'Type (AC|A)\b',' '.join(lines))
            poles = re.findall(r'(\d) Pole',' '.join(lines))
            vals = [int(w[4]) for w in row if 220<w[0]<310 and w[4].isdigit()]
            if types and poles and len(vals)==2:
                attrs=dict(type=types[-1],poles=int(poles[-1]),mA=vals[0],rating=vals[1])
            flags.append('verify RCCB block')
        else:
            category={'3VJ':'MCCB','5SD':'SPD','7KN':'Monitoring'}.get(cat[:3],'Other')
            flags.append('verify family and attributes')
        if not basis or len(prices)!=1 or not paise:
            flags.append('verify price')
        pack = [w[4] for w in tail if price and w[0]>price[0] and re.fullmatch(r'\d+(?:/\d+)?',w[4])]
        if cat.startswith('3NA7 '):
            row=[w for w in row if not (x<w[0]<code[2])]
        if any(w[4]=='+' for w in row):
            flags.append('verify complete kit')
        results.append(dict(display=cat,code=normalized(cat),category=category,attributes=attrs,
                            price=dict(type=kind,paise=paise,basis=basis),pack=pack[-1] if pack else None,
                            stock=True if any(0<x-a<23 and abs(y-b)<3 for a,b,*_ in stock) else None,
                            source=source(page,row),flags=flags))
    if any(r['category']=='MCB' for r in results):
        counts=[len(results),len(codes),sum(bool(re.fullmatch(r'[\d,]+\.-',w[4])) for w in words),
                sum(250<w[0]<300 and 165<w[1]<735 and bool(re.fullmatch(r'\d+(?:\.\d+)?',w[4])) for w in words)]
        if len(set(counts))>1:
            for r in results:
                r['flags'].append('unbalanced block')
    return results


def reconcile(rows, vision, duplicates):
    identities=Counter(v.get('display') for v in vision if isinstance(v,dict))
    expected=Counter(r['display'] for r in rows)
    for r in rows:
        if len(rows)!=len(vision) or identities!=expected:
            r['flags'].append('independent row count differs')
        if r['code'] in duplicates:
            r['flags'].append('duplicate')
        matches=[v for v in vision if isinstance(v,dict) and v.get('display')==r['display']]
        if len(matches)!=1 or any(k not in matches[0] or matches[0][k]!=r[k] for k in ('price','category','attributes','stock','pack')):
            r['flags'].append('no independent agreement')
        r['status']='review' if r['flags'] else 'approved'
        r['confidence']='dual' if not r['flags'] else 'uncertain'
