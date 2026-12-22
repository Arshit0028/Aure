"""Measure candidate yield, independent of sample correctness."""
from collections import Counter
import glob,sys,fitz
from extract import siemens
from vendors import pairs

files=sorted(glob.glob(sys.argv[1]+'/*.pdf'))
for i,make in [(2,'Siemens'),(4,'Siemens'),(6,'Siemens'),(0,'ABB'),(7,'Schneider'),(1,'L&K'),(3,'Havells')]:
    counts=Counter()
    with fitz.open(files[i]) as doc:
        for page in doc:
            rows=siemens(page) if make=='Siemens' else pairs(page,make)
            counts.update(pages=1,with_rows=int(bool(rows)),candidates=len(rows),
                          numeric=sum(r['price']['paise'] is not None for r in rows))
        print(i,make,dict(counts),flush=True)
