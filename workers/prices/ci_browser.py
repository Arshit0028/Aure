"""Run only against the isolated loopback pricing stack."""
import os
import time
from tempfile import TemporaryDirectory

import boto3
import httpx
from playwright.sync_api import sync_playwright
from pymongo import MongoClient

from e2e import exercise


def wait_for(url):
    for _ in range(100):
        try:
            if httpx.get(url, timeout=2).is_success:
                return
        except httpx.HTTPError:
            pass
        time.sleep(1)
    raise RuntimeError('Service failed to start '+url)


if __name__=='__main__':
    assert os.environ['COSTING_TEST_URL']=='http://localhost:5174/costing/workspace?view=pricing'
    assert os.environ['MONGODB_URI']=='mongodb://127.0.0.1:27017/aure_ci_pricing?replicaSet=rs0&directConnection=true'
    db=MongoClient(os.environ['MONGODB_URI']).get_default_database()
    plant=str(db.plants.find_one({'code':'NEMR001'})['_id'])
    wait_for('http://localhost:4001/health')
    wait_for('http://localhost:5174')
    wait_for('http://127.0.0.1:8000/openapi.json')
    storage=boto3.client('s3',endpoint_url='http://127.0.0.1:5010')
    storage.create_bucket(Bucket='test-prices')
    storage.put_bucket_cors(Bucket='test-prices',CORSConfiguration={'CORSRules':[dict(
        AllowedOrigins=['http://localhost:5174'],AllowedMethods=['PUT','GET'],AllowedHeaders=['*'])]})
    with sync_playwright() as pw, TemporaryDirectory() as folder:
        browser=pw.chromium.launch()
        page=browser.new_page()
        page.on('pageerror',lambda e:print('Page error',e))
        page.on('response',lambda r:print(r.status,r.url.split('?')[0]) if r.status>=400 or '/pricing/' in r.url else None)
        try:
            page.goto('http://localhost:5174/login')
            page.locator('input[autocomplete="username"]').fill('price@example.test')
            page.locator('input[autocomplete="current-password"]').fill('SyntheticPriceOnly42!')
            page.get_by_role('button',name='Sign in to workspace').click()
            page.wait_for_function("!!localStorage.getItem('ferp.access')")
            page.evaluate("id=>localStorage.setItem('ferp.plant',id)",plant)
            exercise(page,folder)
            assert db.priceItems.count_documents({'plant':plant,'active':True})==2
            master={r['make']:r['price']['paise'] for r in db.priceItems.find({'plant':plant,'active':True})}
            assert master=={'ABB':503000,'Siemens':73200}
            for quote in db.priceQuotes.find({'plant':plant}):
                for cell in quote['lines'][0]['cells']:
                    assert cell['price']['paise']==master[cell['make']]
            print('Pricing import and export passed')
        except Exception:
            print(page.url,page.locator('body').inner_text()[-1400:])
            page.screenshot(path='failure.png',full_page=True)
            raise
