"""Conservative table candidates. Unverified families always require sign-off."""
import re
from extract import normalized,source,money,basis_at

patterns={
    'ABB':r'[12][A-Z]{2,5}[A-Z0-9]{5,}(?:-\w+)*',
}


def pairs(page,make,words=None):
    words=words or page.get_text('words')
    codes=[w for w in words if re.fullmatch(patterns[make],w[4])]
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
        result.append(dict(display=display,code=normalized(display),category=category,attributes=attrs,
                           price=dict(type=kind,paise=value,basis=basis),pack=None,stock=stock,
                           source=source(page,[code,price]),flags=['verify block and specifications']))
    return result
