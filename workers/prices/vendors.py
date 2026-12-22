"""Conservative table candidates. Unverified families always require sign-off."""
import re
from extract import normalized,source,money,basis_at

patterns={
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
    result=[]
    for code in codes:
        x,y,end,_,display,*_=code
        right=min([w[0] for w in codes if w[0]>x and abs(w[1]-y)<4]+[page.rect.width])
        if make=='ABB' and x<page.rect.width/2:
            right=min(right,page.rect.width/2)
        candidates=sorted([w for w in words if end-1<=w[0]<right and abs(w[1]-y)<3 and
                           re.fullmatch(r'(?:[\d,]{3,}(?:\.\d\d)?|POR|[-–])',w[4])],key=lambda w:w[0])
        if not candidates:
            continue
        price=candidates[0]
        kind,value=money(price[4])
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
        result.append(dict(display=display,code=normalized(display),category=category,attributes=attrs,
                           price=dict(type=kind,paise=value,basis=basis),pack=None,stock=stock,
                           source=source(page,[code,price]),flags=['verify block and specifications']))
    return result
