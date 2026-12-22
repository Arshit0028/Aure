import json
import unittest
from copy import deepcopy

import httpx
from extract import reconcile
from vision import read_page

ROW = dict(display='5SL61017RC', category='MCB',
           attributes=dict(poles=1, rating=1, curve='C', kA=7.5),
           price=dict(type='LIST', basis='MRP', paise=73200), stock=None, pack='1/12')
PRINTED = dict(ROW, price=dict(basis='MRP', printed='732.-'),
               attributes=dict(poles=1, rating=1, curve='C', capacity='7500A'))


class Vision(unittest.TestCase):
    def read(self, value, finish='stop'):
        def post(url, headers, json, timeout):
            self.assertEqual(json['temperature'], 0)
            self.assertNotIn(ROW['display'], str(json))
            self.assertNotIn('732', str(json))
            self.assertIn('data:image/png;base64,', str(json))
            return httpx.Response(200, request=httpx.Request('POST', url), json={
                'choices': [dict(finish_reason=finish, message={'content': value})]})
        return read_page(b'image', {'VISION_URL': 'http://localhost/test', 'VISION_MODEL': 'fixture'}, post)

    def check_row(self, row):
        rows, status = self.read(json.dumps({'rows': [row]}))
        self.assertEqual(status, 'read')
        self.assertEqual(len(rows), 1)
        return rows[0]

    def test_printed_amounts_convert_once(self):
        for printed, expected in [('732.-', 73200), ('732', 73200), ('₹ 732.00', 73200),
                                  ('7.32', 732), ('1,249.05', 124905), ('0.01', 1)]:
            with self.subTest(printed=printed):
                result = self.check_row(dict(PRINTED, price=dict(basis='LP', printed=printed)))
                self.assertEqual(result['price'], dict(type='LIST', basis='LP', paise=expected))

    def test_statuses_are_never_prices(self):
        for printed, kind in [('-', 'NOT_PRICED'), ('–', 'NOT_PRICED'), ('POR', 'PRICE_ON_REQUEST'),
                              ('On Request', 'PRICE_ON_REQUEST'), ('Refer other price list', 'REFER_OTHER_PRICELIST')]:
            with self.subTest(printed=printed):
                result = self.check_row(dict(PRINTED, price=dict(basis=None, printed=printed)))
                self.assertEqual(result['price'], dict(type=kind, basis=None, paise=None))

    def test_agreement_and_disagreement(self):
        self.assertEqual(self.check_row(PRINTED), ROW)
        for change, expected in [
            ({}, 'approved'),
            (dict(price=dict(basis='MRP', printed='732.01')), 'review'),
            (dict(price=dict(basis='MRP', printed='7.32')), 'review'),
            (dict(price=dict(basis='LP', printed='732.-')), 'review'),
            (dict(attributes=dict(PRINTED['attributes'], capacity='1 kA')), 'review'),
            (dict(stock=True), 'review'),
        ]:
            with self.subTest(change=change):
                observed = self.check_row(dict(PRINTED, **change))
                candidate = dict(deepcopy(ROW), flags=[], code=ROW['display'])
                reconcile([candidate], [observed], set())
                self.assertEqual(candidate['status'], expected)
                self.assertEqual(candidate['price']['paise'], 73200)
                reconcile([candidate], [observed], {ROW['display']})
                self.assertEqual(candidate['status'], 'review')

    def test_incomplete_specification_preserves_price_but_never_approves(self):
        for capacity in ['Ampere', '', None]:
            with self.subTest(capacity=capacity):
                row = dict(PRINTED, attributes=dict(PRINTED['attributes'], capacity=capacity))
                readings, status = self.read(json.dumps({'rows': [row, PRINTED]}))
                self.assertEqual(status, 'read')
                self.assertEqual(readings[0]['price'], ROW['price'])
                self.assertIsNone(readings[0]['attributes'])
                self.assertEqual(readings[1], ROW)
                candidate = dict(deepcopy(ROW), flags=[], code=ROW['display'])
                reconcile([candidate], readings[:1], set())
                self.assertEqual(candidate['status'], 'review')
                self.assertIn('no independent agreement', candidate['flags'])

    def test_invalid_amounts_and_old_units_are_rejected(self):
        bad = [dict(type='LIST', basis='MRP', paise=732), dict(type='LIST', basis='MRP', paise=73200.0),
               dict(basis='MRP', printed='732', paise=73200), dict(basis=None, printed='732.-')]
        for token in [732, 732.0, True, None, '', '0', '-1', '7,32', '7₹32', '1O2', '9.999',
                      '1e3', 'unreadable', '90071992547409.92']:
            bad.append(dict(basis='MRP', printed=token))
        for price in bad:
            with self.subTest(price=price):
                data = json.dumps({'rows': [PRINTED, dict(PRINTED, price=price)]})
                self.assertEqual(self.read(data), ([], 'invalid'))

    def test_reject_ambiguity(self):
        for raw in ['{"rows":[],"rows":[]}', 'not JSON', '{"cannot_read":true}',
                    json.dumps({'rows': [dict(PRINTED, stock=1)]}),
                    json.dumps({'rows': [dict(PRINTED, attributes=dict(capacity='7500'))]}),
                    json.dumps({'rows': [dict(PRINTED, attributes=dict(poles=1, Poles=2))]})]:
            rows, status = self.read(raw)
            self.assertEqual(rows, [])
            self.assertNotEqual(status, 'read')
        self.assertEqual(self.read(json.dumps({'rows': [PRINTED]}), 'length'), ([], 'incomplete'))
        self.assertEqual(read_page(b'', {}), ([], 'unconfigured'))

    def test_timeout_preserves_production_limit_and_requires_review(self):
        def timeout_post(url, *, headers, json, timeout):
            self.assertEqual(timeout, 180)
            raise httpx.ReadTimeout('no response')

        result = read_page(b'image', {'VISION_URL': 'http://localhost/test', 'VISION_MODEL': 'fixture'},
                           post=timeout_post)
        self.assertEqual(result, ([], 'unavailable'))
        candidate = dict(deepcopy(ROW), flags=[], code=ROW['display'])
        reconcile([candidate], result[0], set())
        self.assertEqual(candidate['status'], 'review')
