import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { cleanGstin, cleanRow, cleanPhone, cleanIfsc, readTerms, readWorkbook, gstinValid, normaliseSupplier, templateWorkbook } from '../../src/services/supplierIngest.js';

const book = (rows, name = 'Sheet1') => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const OLD = ['Slabname', 'Name', 'GSTNo', 'Supplier Code', 'ContactPerson', 'ContactNumber', 'EmailID', 'SupplierType', 'AddressLine1', 'AddressLine2', 'AddressLine3', 'PanNo', 'PaymentTerm', 'AddedBy', 'Bank Account ', 'IFS Code'];

test('GSTIN: valid kept, URP unregistered, an obvious typo corrected only when the check digit agrees', () => {
  assert.equal(gstinValid('06ICKPS1401K1ZF'), true);
  assert.deepEqual(cleanGstin('06ickps1401k1zf'), { gstin: '06ICKPS1401K1ZF', registered: true });
  assert.deepEqual(cleanGstin('URP'), { gstin: '', registered: false });
  const fixed = cleanGstin('09DIIPA9180GIZ2'); // letter I for the entity number 1
  assert.equal(fixed.gstin, '09DIIPA9180G1Z2');
  assert.equal(fixed.correctedFrom, '09DIIPA9180GIZ2');
  const bad = cleanGstin('02BAUPK9939R1ZP');
  assert.match(bad.error, /not a valid GSTIN \(if the first 14 characters are right, the last should be J\)/);
  assert.match(cleanGstin('02AAACG8584G1').error, /not a valid GSTIN/);
});

test('phones, IFSC and payment terms', () => {
  assert.deepEqual(cleanPhone('78761-05959'), { phone: '7876105959' });
  assert.deepEqual(cleanPhone('000'), { phone: '', dropped: true });
  assert.match(cleanPhone('91985573').warning, /8 digits/);
  assert.deepEqual(cleanPhone('01725003741'), { phone: '01725003741' });
  assert.deepEqual(cleanIfsc('hdfc0003823'), { ifsc: 'HDFC0003823' });
  assert.deepEqual(cleanIfsc('BARBOSECFAR'), { ifsc: 'BARB0SECFAR', correctedFrom: 'BARBOSECFAR' });
  assert.deepEqual(cleanIfsc('SBIN005397'), { ifsc: 'SBIN0005397', correctedFrom: 'SBIN005397' });
  assert.match(cleanIfsc('IDFBINBBMUM').error, /not valid/);
  assert.deepEqual(readTerms('45 Days from the Date of Invoice'), { paymentTerms: '45 Days from the Date of Invoice', paymentTermDays: 45 });
  assert.deepEqual(readTerms('100% Advance'), { paymentTerms: '100% Advance', paymentTermDays: 0, advancePercent: 100 });
  assert.deepEqual(readTerms('As Per PO'), { paymentTerms: 'As Per PO', paymentTermDays: null });
});

test('the old system\'s export is read as it is: columns, placeholders, PAN from GSTIN, city, bank', () => {
  const b = readWorkbook(book([OLD,
    ['No deduction', '3P STEEL INDUSTRIES', '06ICKPS1401K1ZF', 'V000410', '*****', '78761-05959', 'ABC', 'MSME-Manufacturing (Small)', 'DEVKINANDAN SOCIETY', 'PINJORE', 'Haryana', null, '30 Days from the Date of Invoice', 'BRIJ BIHARI', 50200067111522, 'HDFC0003823'],
    ['206AA', 'AMK ENTERPRISES - (2025-26)', 'URP', 'V001232', '-', '000', '****', 'Non-MSME', 'PLOT NO-06, SHOP NO-05', 'SOLAN', 'Himachal Pradesh', null, '100% Advance', 'BRIJ BIHARI', 'A/C NUMBER IS NOT MANTIONED IN BILL', null],
    ['206AA', 'ROOPNAGAR ENTERPRISES', '03AAFCR6724C1ZR', 'V000804', 'X Y', '9876543210', 'a@b.in', 'Non-MSME', 'Plot 1', 'ROPAR', 'Punjab', null, 'As Per PO', 'BRIJ BIHARI', 2278120250000190, 'PUNB0123400'],
  ]));
  assert.equal(b.rows.length, 3);
  assert.equal(b.columns.bankAccountNumber, 'Bank Account');
  const [a, c, d] = b.rows.map((r) => cleanRow(r.raw));
  assert.equal(a.data.pan, 'ICKPS1401K');
  assert.equal(a.data.stateCode, '06');
  assert.equal(a.data.city, 'Pinjore');
  assert.equal(a.data.contactPerson, undefined);
  assert.equal(a.data.email, undefined);
  assert.equal(a.data.bankAccountNumber, '50200067111522');
  assert.equal(a.data.bankName, 'HDFC Bank');
  assert.equal(c.data.name, 'AMK ENTERPRISES');
  assert.equal(c.data.gstin, undefined);
  assert.equal(c.data.stateCode, '02');
  assert.equal(c.data.phone, undefined);
  assert.match(c.data.notes, /not mantioned in bill/i);
  assert.equal(c.data.paymentTermDays, 0);
  assert.equal(c.data.advancePercent, 100);
  assert.equal(d.data.bankAccountNumber, undefined, 'a 16-digit number Excel may have rounded is not imported');
  assert.ok(d.problems.some((p) => /16\+ digits/.test(p.message)));
  assert.equal(d.data.paymentTermDays, null);
});

test('a supplier list needs a name and a GSTIN or code column', () => {
  assert.throws(() => readWorkbook(book([['Item', 'Qty'], ['Bolt', 4]])), /No supplier list found/);
});

test('the template reads back as the import format', () => {
  const b = readWorkbook(templateWorkbook());
  assert.equal(b.sheet, 'Suppliers');
  assert.equal(b.rows.length, 1);
  const r = cleanRow(b.rows[0].raw);
  assert.equal(r.data.name, 'Shivalik Switchgear Pvt Ltd');
  assert.equal(r.data.bankAccountNumber, '50200012345678');
});

test('the supplier form: GSTIN checked when changed, state code and PAN read from it, IFSC checked', () => {
  const body = normaliseSupplier({ gstin: '06ickps1401k1zf', bankIfsc: 'hdfc0003823' });
  assert.equal(body.stateCode, '06');
  assert.equal(body.state, 'Haryana');
  assert.equal(body.pan, 'ICKPS1401K');
  assert.equal(body.bankName, 'HDFC Bank');
  assert.throws(() => normaliseSupplier({ gstin: '1234567891' }), /not valid/);
  /* an old wrong GSTIN left as it is does not block editing the rest of the supplier */
  assert.doesNotThrow(() => normaliseSupplier({ gstin: '1234567891', phone: '9816000000' }, { gstin: '1234567891' }));
  assert.throws(() => normaliseSupplier({ bankIfsc: 'XYZ' }), /IFSC XYZ is not valid/);
});
