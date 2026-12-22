"""Conservative table candidates. Unverified families always require sign-off."""
import re
from extract import normalized,source,money,basis_at

patterns={
    'Havells':r'[A-Z]{2,8}[A-Z0-9#$*.-]{4,}',
    'L&K':r'[A-Z]{2,6}[0-9][A-Z0-9-]{3,}',
    'Schneider':r'(?:[A-Z]{1,5}[0-9][A-Z0-9-]{4,}|[0-9]{5})',
    'ABB':r'[12][A-Z]{2,5}[A-Z0-9]{5,}(?:-\w+)*',
}


def pairs(page,make,words=None):
    words=words or page.get_text('words')
    codes=[w for w in words if re.fullmatch(patterns[make],w[4])]
    if make=='Schneider':
        # Bare references are only candidates under an aligned reference heading.
        headers=[w for w in words if w[4].lower().startswith('reference')]
        codes=[w for w in codes if not w[4].isdigit() or any(h[1]<w[1] and abs(w[0]-h[0])<30 for h in headers)]
    merged=merged_prices(page,words) if make=='Havells' else []
    result=[]
    for code in codes:
        x,y,end,_,display,*_=code
        right=min([w[0] for w in codes if w[0]>x and abs(w[1]-y)<4]+[page.rect.width])
        if make=='ABB' and x<page.rect.width/2:
            right=min(right,page.rect.width/2)
        candidates=sorted([w for w in words if end-1<=w[0]<right and abs(w[1]-y)<3 and
                           re.fullmatch(r'(?:[\d,]{3,}(?:\.\d\d)?|POR|[-–])',w[4])],key=lambda w:w[0])
        request=[]
        if make=='Havells':
            request=sorted([w for w in words if end<=w[0]<right and abs(w[1]-y)<3 and w[4].lower() in ('on','request')],key=lambda w:w[0])
            if [w[4].lower() for w in request]==['on','request']:
                candidates=[request[0]]
            elif not candidates:
                candidates=[v for box,v in merged if end<=v[0]<right and box[1]<(y+code[3])/2<box[3]]
        if len(candidates)!=1:
            continue
        price=candidates[0]
        kind,value=money('On Request' if request else price[4])
        basis=basis_at(words,price[0],y)
        attrs={}
        category='Other'
        stock=None
        if make=='ABB' and display.startswith(('1SBE','1SAE')):
            category='Installation contactor'
            types=[w[4] for w in words if 0<x-w[0]<75 and abs(w[1]-y)<3 and w[4].startswith(('ESB','EN'))]
            if len(types)==1:
                attrs['type']=types[0]
        if make=='Schneider':
            stock=True if any(w[4]==';' and 0<=w[0]-end<8 and abs(w[1]-y)<3 for w in words) else None
            if display.startswith('LV') and any(w[4]=='Breakers' for w in words):
                category='MCCB'
                currents=[w[4] for w in words if w[0]<x and abs(w[1]-y)<3 and re.fullmatch(r'[0-9]+A',w[4])]
                if len(currents)==1:
                    attrs['rating']=int(currents[0][:-1])
        if make=='L&K' and re.fullmatch('DZ[0-9][TF][0-9]{4}[DNH][A-Z0-9]+',display):
            category='MCCB'
            line=' '.join(w[4] for w in words)
            if 'Pole' in line:
                attrs['poles']=3 if display[3]=='T' else 4
            for token in ('36','50','80'):
                if re.search(display[8]+r'\s*=\s*'+token+'kA',line):
                    attrs['kA']=int(token)
            ranges=[w[4] for w in words if abs(w[1]-y)<3 and re.fullmatch(r'[0-9]+-[0-9]+',w[4])]
            if len(ranges)==1:
                attrs['releaseRange']=ranges[0]
        if make=='Havells':
            stock=True if any(w[4]=='p' and abs(w[1]-y)<3 and abs(w[0]-x)<15 for w in words) else None
            hsn=[w for w in words if w[1]<y and re.fullmatch('[0-9]{8}',w[4]) and
                 any(t[4]=='HSN' and abs(w[1]-t[1])<3 and 0<w[0]-t[0]<90 for t in words)]
            if hsn:
                attrs['HSN']=max(hsn,key=lambda w:w[1])[4]
            if display.startswith('IHA'):
                category='ACB'
        result.append(dict(display=display,code=normalized(display),category=category,attributes=attrs,
                           price=dict(type=kind,paise=value,basis=basis),pack=None,stock=stock,
                           source=source(page,[code,price]+request),flags=['verify block and specifications']))
    return result


def merged_prices(page,words):
    """Only propagate a sole price within the exact detected cell."""
    cells=[]
    if not hasattr(page,'find_tables'):
        return cells
    for table in page.find_tables().tables:
        for box in table.cells:
            if not box or box[3]-box[1]<14:
                continue
            contents=[w for w in words if box[0]<(w[0]+w[2])/2<box[2] and box[1]<(w[1]+w[3])/2<box[3]]
            if len(contents)==1 and re.fullmatch(r'[0-9,]+\.\d{2}',contents[0][4]):
                cells.append((box,contents[0]))
    return cells
