import asyncio,base64,hashlib,hmac,json,os,re,tempfile
from collections import Counter
from contextlib import asynccontextmanager
import boto3,fitz,httpx
from botocore.config import Config
from bullmq import Queue,Worker
from fastapi import FastAPI,HTTPException,Header
from pymongo import MongoClient
from extract import siemens,reconcile
from render import export
from vendors import pairs

env=os.environ
if not env.get('PRICE_SECRET'):
    raise RuntimeError('Set a nonempty shared secret')
bucket=env['PRICE_BUCKET']
s3=boto3.client('s3',endpoint_url=env.get('S3_ENDPOINT'),config=Config(signature_version='s3v4',request_checksum_calculation='when_required'))
db=MongoClient(env['MONGODB_URI']).get_default_database()
opts={'connection':env['REDIS_URL']}
queue=Queue('priceBooks',opts)


def vision(png):
    if not env.get('VISION_URL'):
        return []
    prompt="""Read this electrical price list independently. Return JSON {"rows":[{"display":"printed catalogue number","category":"MCB or RCCB or SPD or MCCB or Other","attributes":{"poles":1,"rating":1,"curve":"C","kA":7.5},"price":{"type":"LIST","paise":12300,"basis":"MRP"},"stock":true,"pack":"1/12"}]} using actual values only. Include each row, observe group headings, footnotes, LP vs MRP, orange square stock (null if no mark), null paise for PRICE_ON_REQUEST, REFER_OTHER_PRICELIST or NOT_PRICED. Return {"cannot_read":true} when uncertain."""
    try:
        response=httpx.post(env['VISION_URL'],headers={'Authorization':'Bearer '+env['VISION_KEY']},
            json=dict(model=env['VISION_MODEL'],temperature=0,messages=[dict(role='user',content=[
                dict(type='text',text=prompt),dict(type='image_url',image_url=dict(url='data:image/png;base64,'+base64.b64encode(png).decode()))])]),timeout=120)
        data=json.loads(response.raise_for_status().json()['choices'][0]['message']['content'])
        return [] if data.get('cannot_read') or not isinstance(data.get('rows'),list) else data['rows']
    except (httpx.HTTPError,ValueError,KeyError,IndexError,TypeError,AttributeError):
        return []


def effective_date(cover):
    compact=re.sub(r'\s+', '', cover.upper())
    found=re.search(r'(?:WITHEFFECTFROM|W\.?E\.?F\.?)(?:([0-9]{1,2})(?:ST|ND|RD|TH)?([A-Z]+)|([A-Z]+)([0-9]{1,2})(?:ST|ND|RD|TH)?),?([0-9]{4})',compact)
    if not found:
        return None
    day,month=found[1] or found[4],found[2] or found[3]
    from datetime import datetime
    for fmt in ('%d%B%Y','%d%b%Y'):
        try:
            return datetime.strptime(day+month+found[5],fmt).date().isoformat()
        except ValueError:
            pass
    return None


def process(book):
    key={'plant':book['plant'],'book':book['_id']}
    with tempfile.NamedTemporaryFile() as f:
        s3.download_fileobj(bucket,book['path'],f)
        f.seek(0)
        digest=file_hash(f)
        if not hmac.compare_digest(digest,book['sha256']):
            raise ValueError('Upload checksum mismatch')
        with fitz.open(f.name,filetype='pdf') as doc:
            cover=doc[0].get_text()
            date=effective_date(cover)
            counts=Counter()
            if not 0<len(doc)<=2000:
                raise ValueError('Review document page count')
            for p in doc:
                text=p.get_text()
                kind='cover' if not p.number else 'index' if re.search(r'(?im)^\s*(index|contents)\s*$',text) else 'table' if re.search(r'\d+\.-|\bPOR\b|\b3VJ\d|\bMRP|\bLP\b',text,re.I) else 'check'
                if book['make']=='L&K':
                    match=re.search(r'Lauritz Knudsen, (\d{2})\.(\d{2})\.(\d{4})',text)
                    if match and not date:
                        date=f'{match[3]}-{match[2]}-{match[1]}'
                if kind=='check' and not re.search(r'\d{3,}|[A-Z]{2}\d|[0-9]\.[-]',text) and text.strip():
                    kind='marketing'
                if kind=='check' and re.search(r'(?i)(corporate office|contact us)',text) and not re.search(r'\bMRP|\bLP|\d+\.-',text):
                    kind='contact'
                scale=min(2,3000/max(p.rect.width,p.rect.height))
                png=p.get_pixmap(matrix=fitz.Matrix(scale,scale)).tobytes()
                path=book['path']+'.'+str(p.number+1)+'.png'
                s3.put_object(Bucket=bucket,Key=path,Body=png,ContentType='image/png')
                rows=[]
                seen=[]
                if kind in ('table','check'):
                    rows=siemens(p) if book['make']=='Siemens' else pairs(p,book['make'])
                    seen=vision(png)
                # A vision-only result is a review hint, never an importable record.
                remaining=Counter(r['display'] for r in rows)
                hints=[]
                for v in seen:
                    if isinstance(v,dict) and isinstance(v.get('display'),str):
                        if remaining[v['display']]>0:
                            remaining[v['display']]-=1
                        else:
                            hints.append(v['display'][:100])
                counts.update(r['code'] for r in rows)
                reconcile(rows,seen,set())
                for r in rows:
                    r['source'].update(file=book['name'],book=book['_id'])
                    r.update(key,make=book['make'])
                if rows:
                    db.priceRows.insert_many(rows)
                db.pricePages.insert_one(dict(key,page=p.number+1,path=path,kind=kind,
                    count=len(rows),visionCount=len(seen),hints=hints,checked=False,
                    size=list(p.rect)[2:],words=[list(w[:5]) for w in p.get_text('words',sort=True)]))
            db.priceRows.update_many(dict(key,code={'$in':[c for c,n in counts.items() if n>1]}),
                {'$set':{'status':'review','confidence':'uncertain'},'$addToSet':{'flags':'duplicate'}})
            db.priceBooks.update_one({'_id':book['_id']},{'$set':dict(status='review',effective=date,pages=len(doc))})


def run(data):
    collection=db.priceBooks if data['type']=='import' else db.priceExports
    query={'_id':data['id'],'plant':data['plant'],'status':'queued'}
    item=collection.find_one_and_update(query,{'$set':{'status':'processing'}})
    if not item:
        return
    try:
        if data['type']=='import':
            process(item)
        else:
            content=export(item)
            s3.put_object(Bucket=bucket,Key=item['path'],Body=content,
                ContentType='application/pdf' if item['format']=='pdf' else 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
            collection.update_one({'_id':item['_id']},{'$set':{'status':'ready'}})
    except Exception:
        collection.update_one({'_id':item['_id']},{'$set':{'status':'failed'}})
        raise


async def handle(job,token):
    await asyncio.to_thread(run,job.data)


@asynccontextmanager
async def lifespan(app):
    worker=Worker('priceBooks',handle,opts)
    yield
    await worker.close()
    await queue.close()


app=FastAPI(lifespan=lifespan)


@app.post('/')
async def command(data:dict,authorization:str=Header()):
    if not hmac.compare_digest(authorization,'Bearer '+env['PRICE_SECRET']):
        raise HTTPException(403)
    if data['type'] in ('import','export'):
        await queue.add(data['type'],data)
        return {'queued':True}
    put=data['type']=='put'
    params=dict(Bucket=bucket,Key=data['path'])
    if put:
        params.update(ContentType='application/pdf',ContentLength=data['size'])
    return {'url':s3.generate_presigned_url('put_object' if put else 'get_object',Params=params,ExpiresIn=900)}


def file_hash(f):
    digest=hashlib.sha256()
    for chunk in iter(lambda:f.read(1024*1024),b''):
        digest.update(chunk)
    return digest.hexdigest()
