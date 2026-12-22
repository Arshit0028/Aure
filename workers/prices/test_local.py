import unittest
from io import BytesIO
from tempfile import TemporaryDirectory
import fitz
from openpyxl import load_workbook
from e2e import book
from extract import siemens,reconcile,money
from vendors import pairs
from render import export,grid


class Local(unittest.TestCase):
    def test_browser_inputs(self):
        with TemporaryDirectory() as folder:
            for make,n in [('Siemens',73200),('ABB',503000)]:
                with fitz.open(book(folder,make)) as pdf:
                    rows=siemens(pdf[1]) if make=='Siemens' else pairs(pdf[1],make)
                    self.assertEqual([r['price']['paise'] for r in rows],[n])
                    self.assertIn(rows[0]['price']['basis'],['MRP','LP'])
                    reconcile(rows,[],set())
                    self.assertEqual(rows[0]['status'],'review')

    def test_invalid(self):
        for raw in ['-', 'POR','On Request','5,03','1O00']:
            self.assertIsNone(money(raw)[1])

    def test_grid(self):
        job=dict(voltage='HT',makes=['Siemens','ABB'],format='xlsx',lines=[
            dict(panel='=1+2',feeder='F',item='MCB',qty=2,cells=[
                dict(make='Siemens',display='A',price=dict(paise=73200,basis='MRP'),bps=1000,net=65880,total=131760,source=dict(file='PL',page=5)),
                dict(make='ABB',display='B',price=dict(type='PRICE_ON_REQUEST',paise=None),bps=0,net=None,total=None,source=dict(note='Request'))])])
        rows=list(grid(job))
        self.assertEqual(rows[1][1],set(range(3,8)))
        sheet=load_workbook(BytesIO(export(job))).active
        self.assertEqual(sheet['A2'].data_type,'s')
        self.assertEqual(sheet['H3'].value,'1317.60')
        self.assertEqual(sheet['M2'].value,'Excluded')
        self.assertIn('PL, p.5',sheet['A4'].value)
