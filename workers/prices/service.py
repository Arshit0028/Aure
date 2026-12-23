import asyncio,hashlib,hmac,os,re,tempfile
from collections import Counter
from contextlib import asynccontextmanager
import boto3,fitz
from tables import read_candidates, visual_lines
from botocore.config import Config
from bullmq import Queue,Worker
from fastapi import FastAPI,HTTPException,Header
from pymongo import MongoClient
from render import export
from vision import provider

env=os.environ
if not env.get('PRICE_SECRET'):
    raise RuntimeError('Set a nonempty shared secret')
bucket=env['PRICE_BUCKET']
s3=boto3.client('s3',endpoint_url=env.get('S3_ENDPOINT'),config=Config(signature_version='s3v4',request_checksum_calculation='when_required'))
db=MongoClient(env.get('MONGODB_URI') or env['MONGO_URI'], serverSelectionTimeoutMS=7000).get_default_database()
opts={'connection':env['REDIS_URL']}
queue=Queue('priceBooks',opts)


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


def read_document_page(p, book, key):
    # Use one unrotated coordinate space for text, selection and review image.
    p.set_rotation(0)
    width, height = p.rect.width, p.rect.height
    scale = min(200/72, 3000/max(width, height))
    pix = p.get_pixmap(matrix=fitz.Matrix(scale, scale))
    png = pix.tobytes()
    path = book['path']+'.'+str(p.number+1)+'.png'
    s3.put_object(Bucket=bucket, Key=path, Body=png, ContentType='image/png')
    lines = visual_lines(p.get_text('words'))
    vision_image = png if len(png) <= 2900000 else pix.tobytes('jpeg', jpg_quality=85)
    try:
        rows, issues, status, seen = read_candidates(p, book['make'], lines, vision_image)
    except Exception as exc:
        # The reviewer can still inspect the original and mark missing rows.
        rows, issues, status, seen = [], ['Extraction failed · '+type(exc).__name__], 'failed', 0
    for r in rows:
        r['source'].update(file=book['name'], book=book['_id'])
        r.update(key, make=book['make'])
    words = [list(w[:5])+[i] for i, line in enumerate(lines, 1) for w in line]
    kind = 'table' if rows else 'check' if issues else 'other'
    page = dict(key, page=p.number+1, path=path, kind=kind, count=len(rows), visionStatus=status,
                visionCount=seen, issues=issues, checked=False, size=[width, height], words=words,
                flagged=sum(bool(r['flags']) for r in rows))
    return page, rows


def process(book):
    key = {'plant': book['plant'], 'book': book['_id']}
    target = {'plant': book['plant'], '_id': book['_id']}
    with tempfile.NamedTemporaryFile() as f:
        s3.download_fileobj(bucket, book['path'], f)
        f.seek(0)
        if not hmac.compare_digest(file_hash(f), book['sha256']):
            raise ValueError('Upload checksum mismatch')
        with fitz.open(f.name, filetype='pdf') as doc:
            if doc.needs_pass:
                raise ValueError('Unlock the password-protected PDF before upload')
            if not 0 < len(doc) <= 2000:
                raise ValueError('Upload a PDF with 1 to 2000 pages')
            date = None
            counts = Counter()
            totals = dict(pages=len(doc), processed=0, failedPages=0, rowCount=0, issues=0)
            db.priceBooks.update_one(target, {'$set': totals})
            for i in range(len(doc)):
                try:
                    p = doc[i]
                    if not date:
                        text = p.get_text()
                        date = effective_date(text) if not i else None
                        if book['make'] == 'L&K':
                            match = re.search(r'Lauritz Knudsen, (\d{2})\.(\d{2})\.(\d{4})', text)
                            if match and not date:
                                date = f'{match[3]}-{match[2]}-{match[1]}'
                    page, rows = read_document_page(p, book, key)
                except Exception as exc:
                    page = dict(key, page=i+1, kind='failed', checked=False, count=0,
                                issues=['Page unavailable · '+type(exc).__name__], visionStatus='failed')
                    rows = []
                    totals['failedPages'] += 1
                counts.update(r['code'] for r in rows if r['code'])
                if rows:
                    db.priceRows.insert_many(rows)
                db.pricePages.insert_one(page)
                totals['processed'] += 1
                totals['rowCount'] += len(rows)
                totals['issues'] += len(page['issues'])
                db.priceBooks.update_one(target, {'$set': totals})
            db.priceRows.update_many(dict(key, code={'$in': [c for c, n in counts.items() if n > 1]}),
                {'$set': {'status': 'review', 'confidence': 'uncertain'}, '$addToSet': {'flags': 'duplicate'}})
            totals.update(status='review', printedEffective=date, effective=date or book.get('effective'))
            db.priceBooks.update_one(target, {'$set': totals})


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
    except Exception as exc:
        reason = 'Could not read file. Check storage and retry.'
        if isinstance(exc, fitz.FileDataError):
            reason = 'Invalid or corrupt PDF. Upload a readable copy.'
        elif isinstance(exc, ValueError) and str(exc).startswith(('Unlock the', 'Upload a PDF', 'Upload checksum')):
            reason = str(exc)
        collection.update_one({'_id':item['_id']},{'$set':{'status':'failed', 'error': reason}})
        raise


async def handle(job,token):
    await asyncio.to_thread(run,job.data)


def indexes():
    db.priceBooks.create_index([('plant',1),('at',-1),('_id',1)])
    db.pricePages.create_index([('plant',1),('book',1),('page',1)])
    db.priceRows.create_index([('plant',1),('book',1),('source.page',1)])
    db.priceItems.create_index([('plant',1),('active',1),('_id',1)])
    db.priceItems.create_index([('plant',1),('active',1),('make',1),('_id',1)])


@asynccontextmanager
async def lifespan(app):
    await asyncio.to_thread(indexes)
    worker=Worker('priceBooks',handle,opts)
    yield
    await worker.close()
    await queue.close()


app=FastAPI(lifespan=lifespan)


@app.post('/')
async def command(data:dict,authorization:str=Header()):
    if not hmac.compare_digest(authorization,'Bearer '+env['PRICE_SECRET']):
        raise HTTPException(403)
    if data['type']=='health':
        try:
            await asyncio.wait_for(asyncio.gather(
                queue.client.ping(), asyncio.to_thread(db.command, 'ping'),
                asyncio.to_thread(s3.head_bucket, Bucket=bucket)), timeout=10)
        except Exception:
            raise HTTPException(503, 'Dependency unavailable') from None
        url,model,_=provider(env)
        return {'ready':True, 'database':db.name, 'vision':bool(url and model)}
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
