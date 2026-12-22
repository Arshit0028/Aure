import json
import unittest
from copy import deepcopy
import httpx
from vision import read_page
from extract import reconcile

ROW=dict(display='5SL61017RC',category='MCB',attributes=dict(poles=1,rating=1,curve='C',kA=7.5),
         price=dict(type='LIST',basis='MRP',paise=73200),stock=True,pack='1/12')


class Vision(unittest.TestCase):
    def read(self, value, finish='stop'):
        def post(url,headers,json,timeout):
            self.assertEqual(json['temperature'],0)
            self.assertNotIn(ROW['display'],str(json))
            self.assertIn('data:image/png;base64,',str(json))
            return httpx.Response(200,request=httpx.Request('POST',url),json={
                'choices':[dict(finish_reason=finish,message={'content':value})]})
        return read_page(b'image',{'VISION_URL':'http://localhost/test','VISION_MODEL':'fixture'},post)

    def test_agreement_and_disagreement(self):
        for amount,expected in [(73200,'approved'),(73201,'review')]:
            vision=deepcopy(ROW)
            vision['price']['paise']=amount
            rows,status=self.read(json.dumps({'rows':[vision]}))
            self.assertEqual(status,'read')
            candidate=dict(ROW,flags=[],code=ROW['display'])
            reconcile([candidate],rows,set())
            self.assertEqual(candidate['status'],expected)
            reconcile([candidate],rows,{ROW['display']})
            self.assertEqual(candidate['status'],'review')

    def test_reject_ambiguity(self):
        for raw in ['{"rows":[],"rows":[]}', 'not JSON','{"cannot_read":true}',
                    json.dumps({'rows':[dict(ROW,stock=1)]}),
                    json.dumps({'rows':[dict(ROW,price=dict(ROW['price'],paise=73200.0))]})]:
            rows,status=self.read(raw)
            self.assertEqual(rows,[])
            self.assertNotEqual(status,'read')
        self.assertEqual(self.read(json.dumps({'rows':[ROW]}),'length'),([], 'incomplete'))
        self.assertEqual(read_page(b'',{}),([], 'unconfigured'))
