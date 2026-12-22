import glob,sys,fitz
from extract import siemens,reconcile,normalized
files=sorted(glob.glob(sys.argv[1]+'/*.pdf'))
assert normalized('3TW7291-1A^64')==normalized('3TW72911A.64')
assert normalized('3NA7 802-0RC')=='3NA78020RC'
for i,p,c,n,a in [
 (2,5,'5SL61017RC',732,dict(poles=1,rating=1,curve='C')),
 (2,5,'5SL64637RC',5272,dict(poles=4,rating=63,curve='C')),
 (2,9,'5SL74408RC',7860,dict(poles=4,rating=40,curve='D',kA=10)),
 (2,18,'5SV33166RC',19075,dict(poles=2,mA=30,rating=63,type='A')),
 (2,39,'5SD74610RC',6250,{}),(2,29,'7KN11110MC00',None,{}),
 (2,48,'3VJ1096-1DA32-0AA0',None,{}),(6,32,'3VJ1096-1DA32-0AA0',12090,{})]:
 with fitz.open(files[i]) as doc:
    rows=siemens(doc[p-1])
    r,=[r for r in rows if r['display']==c]
    print(p,c,r['price'],r['attributes'],r['stock'],r['flags'])
    assert r['price']['paise']==(n*100 if n else None)
    assert a.items()<=r['attributes'].items() and r['source']['raw']
    if n==732: assert r['stock']
    if p==29: assert r['price']['type']=='PRICE_ON_REQUEST'
    reconcile(rows,[],set())
    assert all(x['status']=='review' for x in rows)
