import json
import unittest
from unittest.mock import patch

import fitz
import httpx

from tables import read_candidates, visual_lines
from vision import read_page, table_result


class Tables(unittest.TestCase):
    def setUp(self):
        self.doc = fitz.open()
        self.addCleanup(self.doc.close)
        self.p = self.doc.new_page()

    def line(self, number, fields):
        for x, value in fields:
            self.p.insert_text((x, 20+number*18), value, fontsize=9)

    def read(self, results=None):
        def mock(image):
            if results is None:
                return [], 'cannot_read'
            return results, 'read'
        return read_candidates(self.p, 'New make', visual_lines(self.p.get_text('words')), b'', mock)

    def test_first_page_flat_merged_and_indian_grouping(self):
        self.line(1, [(10, 'Category: Switch')])
        self.line(2, [(10, 'Series: Isolators')])
        x = [10, 75, 195, 245, 290, 335, 390, 450, 510]
        self.line(3, zip(x, 'Code Description Rating Poles kA Voltage Type Unit MRP'.split()))
        self.line(4, zip(x, ['AA-1', 'Main isolator', '100', '3', '25', '415', 'AC', 'Nos', '1,25,000.50']))
        self.line(5, zip(x, ['AA-2', 'Spare isolator', '200', '4', '25', '415', 'AC', '', '1,80,000']))
        self.line(6, [(20, 'GST extra')])
        rows, issues, status, _ = self.read()
        self.assertEqual((len(rows), issues, status), (2, [], 'cannot_read'))
        self.assertTrue(all('No independent price confirmation' in r['flags'] for r in rows))
        self.assertEqual(rows[0]['price']['paise'], 12500050)
        self.assertEqual(rows[0]['description'], 'Main isolator')
        self.assertEqual(rows[0]['source']['line'], 4)
        self.assertEqual(rows[1]['source']['page'], 1)
        self.assertEqual((rows[1]['category'], rows[1]['unit'], rows[1]['series'], rows[1]['gstNote']),
                         ('Switch', 'Nos', 'Isolators', 'GST extra'))
        self.assertEqual(rows[1]['attributes'], dict(rating='200', poles='4', kA='25', voltage='415', type='AC'))
        self.assertTrue(all(r['status'] == 'review' for r in rows))

    def test_matrix_each_cell_has_separate_evidence_and_no_imputation(self):
        self.line(1, [(20, 'Category: MCB')])
        self.line(2, [(20, 'Rating'), (120, '1P LP'), (290, '2P LP')])
        self.line(3, [(20, '6A'), (120, 'A-1 240.50'), (290, 'B-1 342.00')])
        self.line(4, [(20, '10A'), (120, 'A-1 289.50'), (290, 'B-2 -')])
        self.line(5, [(20, '* Confirm packing')])
        rows, _, _, _ = self.read([])
        self.assertEqual([r['price']['paise'] for r in rows], [24050, 34200, 28950, None])
        self.assertEqual([r['display'] for r in rows], ['A-1', 'B-1', 'A-1', 'B-2'])
        self.assertEqual([r['attributes']['poles'] for r in rows], ['1','2','1','2'])
        self.assertEqual([r['source']['line'] for r in rows], [3,3,4,4])
        self.assertIn('duplicate', rows[0]['flags'])
        self.assertEqual(rows[2]['footnote'], '* Confirm packing')

    def test_scan_rejects_unsourced_price_and_keeps_good_rows(self):
        record = dict(display='S42', category='Fan', price=dict(basis='LP', printed='420.00'),
                      raw='S42 420.00', bbox=[30, 150, 850, 175])
        rows, errors, _, n = self.read([dict(record, raw='S42 1420.00'), record])
        self.assertEqual((n, len(rows), len(errors)), (2, 1, 1))
        self.assertEqual(rows[0]['source']['line'], 1)
        self.assertEqual(rows[0]['price']['paise'], 42000)
        self.assertEqual(rows[0]['status'], 'review')
        self.assertEqual(rows[0]['confidence'], 'uncertain')
        self.assertTrue(self.read([])[1])

    def test_independent_price_disagreement_does_not_replace_text(self):
        self.line(1, [(10, 'Category: Switch')])
        self.line(2, [(20, 'Reference'), (200, 'MRP')])
        self.line(3, [(20, 'Z19'), (200, '612')])
        other=dict(display='Z19',category='Switch',raw='Z19 812',bbox=[29,77,400,92],
                   price=dict(printed='812',basis='MRP'))
        rows,_,status,count=self.read([other])
        self.assertEqual((status,count,len(rows)),('read',1,1))
        self.assertEqual(rows[0]['price']['paise'],61200)
        self.assertIn('OCR disagrees · compare image',rows[0]['flags'])
        self.assertEqual(rows[0]['status'],'review')

    def test_odd_prices_and_malformed_grouping(self):
        self.line(1, [(20, 'Reference'), (200, 'MRP')])
        for i, price in enumerate(('105', '102', '103', '99999', '1,0', '0')):
            self.line(i+2, [(20, f'Z{i}'), (200, price)])
        rows, *_ = self.read([])
        self.assertIn('Unusual price', rows[3]['flags'])
        self.assertEqual([r['price']['paise'] for r in rows[-2:]], [None, None])

    @patch('time.sleep')
    def test_provider_retry_incomplete_and_secret_isolation(self, sleep):
        statuses = iter([429, 503, 200])
        def post(url, headers, json, timeout):
            self.assertEqual(url, 'https://api.groq.com/openai/v1/chat/completions')
            self.assertEqual(headers['Authorization'], 'Bearer fixture')
            self.assertNotIn('fixture', str(json))
            return httpx.Response(next(statuses), request=httpx.Request('POST', url),
                json={'choices': [{'message': {'content': '{"rows":[]}'}}]})
        config = dict(PRICE_AI_PROVIDER='groq', PRICE_GROQ_MODEL='test', GROQ_API_KEY='fixture',
                      VISION_URL='https://example.invalid')
        self.assertEqual(read_page(b'image', config, post, decoder=table_result), ([], 'read'))
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(read_page(b'', {}, post)[1], 'unconfigured')
        self.assertEqual(read_page(bytes(2900001), config, post)[1], 'image_too_large')
        with self.assertRaises(ValueError):
            table_result(json.dumps(dict(wrong=[])))
