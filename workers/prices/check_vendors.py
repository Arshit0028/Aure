import glob,sys,fitz
from vendors import pairs
from fixtures import fixtures
from extract import reconcile


def check(make,expected,rows):
    reconcile(rows,[],set())
    assert all(r['status']=='review' for r in rows)
    found={r['display']:r['price']['paise'] for r in rows}
    errors=[(c,p,found.get(c)) for c,p in expected if found.get(c)!=p]
    print(make,len(expected),'catalogue',sum(c in found for c,p in expected),'price',len(expected)-len(errors),'errors',errors[:3],flush=True)
    assert not errors and len(expected)>=30


if __name__=='__main__':
    files=sorted(glob.glob(sys.argv[1]+'/*.pdf'))
    for (make,index,page),expected in fixtures.items():
        with fitz.open(files[index]) as doc:
            check(make,expected,pairs(doc[page-1],make))
