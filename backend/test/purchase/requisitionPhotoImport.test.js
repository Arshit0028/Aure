import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectImageMime,
  freeQtyOf,
  resolveDepartmentId,
  stripTrailingMake,
  cleanHsn,
  cleanGstPct,
  parseVisionRequisition,
  hasDimensionConflict,
  matchLineToMaster,
  resolveUomId,
  resolveMaterialGroupId,
  resolveTaxId,
  buildNewItemDraft,
  readRequisitionPhotoVision,
} from '../../src/services/requisitionPhotoImport.js';
import {
  requisitionState,
  requisitionDetailsHtml,
} from '../../src/services/mail/documentMail.js';

const UOMS = [
  { _id: '507f1f77bcf86cd799439011', code: 'NOS', name: 'Numbers' },
  { _id: '507f1f77bcf86cd799439012', code: 'KG', name: 'Kilogram' },
  { _id: '507f1f77bcf86cd799439013', code: 'MTR', name: 'Metre' },
  { _id: '507f1f77bcf86cd799439014', code: 'LTR', name: 'Litre' },
];

const GROUPS = [
  { _id: '507f1f77bcf86cd799439021', code: 'ELE', name: 'Electrical & Switchgear', isActive: true },
  { _id: '507f1f77bcf86cd799439022', code: 'FAS', name: 'Fasteners & Hardware', isActive: true },
  { _id: '507f1f77bcf86cd799439023', code: 'TRF', name: 'Transformer Raw Material', isActive: true },
  { _id: '507f1f77bcf86cd799439024', code: 'GEN', name: 'General Consumables', isActive: true },
];

const TAXES = [
  { _id: '507f1f77bcf86cd799439031', code: 'GST-5', name: 'GST 5%', rate: 5, isActive: true },
  { _id: '507f1f77bcf86cd799439032', code: 'GST-12', name: 'GST 12%', rate: 12, isActive: true },
  { _id: '507f1f77bcf86cd799439033', code: 'GST-18', name: 'GST 18%', rate: 18, isActive: true },
  { _id: '507f1f77bcf86cd799439034', code: 'GST-28', name: 'GST 28%', rate: 28, isActive: true },
];

const ITEMS = [
  {
    _id: '607f1f77bcf86cd799439101',
    sku: 'RM-ELE-0016',
    name: 'MCB 16A 2P C-Curve 10kA',
    specifications: '16A, 2 Pole, C Curve, 240/415V AC, 10kA',
    catalogueMake: 'Schneider',
    catalogueNo: 'A9N1P16C',
    uom: UOMS[0],
    isProduct: false,
    isActive: true,
  },
  {
    _id: '607f1f77bcf86cd799439102',
    sku: 'RM-ELE-0032',
    name: 'MCB 32A 2P C-Curve 10kA',
    specifications: '32A, 2 Pole, C Curve, 240/415V AC, 10kA',
    catalogueMake: 'Schneider',
    catalogueNo: 'A9N1P32C',
    uom: UOMS[0],
    isProduct: false,
    isActive: true,
  },
  {
    _id: '607f1f77bcf86cd799439103',
    sku: 'RM-FAS-0008',
    name: 'SS 304 Hex Bolt M8 x 40mm',
    specifications: 'SS 304 Grade, M8 x 40mm full thread',
    catalogueMake: '',
    catalogueNo: '',
    uom: UOMS[0],
    isProduct: false,
    isActive: true,
  },
  {
    _id: '607f1f77bcf86cd799439104',
    sku: 'FG-TRF-0100',
    name: '100 kVA Distribution Transformer',
    specifications: '11kV/433V',
    uom: UOMS[0],
    isProduct: true,
    isActive: true,
  },
];

test('detectImageMime identifies JPEG, PNG, and WebP by magic bytes and rejects non-images', () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  const fakePdf = Buffer.from('%PDF-1.7 not an image at all');

  assert.equal(detectImageMime(jpg, 'slip.jpg'), 'image/jpeg');
  assert.equal(detectImageMime(png, 'slip.png'), 'image/png');
  assert.equal(detectImageMime(webp, 'slip.webp'), 'image/webp');
  assert.throws(() => detectImageMime(fakePdf, 'slip.jpg'), /valid photo/i);
  assert.throws(() => detectImageMime(Buffer.alloc(4), 'empty.jpg'), /empty or unreadable/i);
});

test('stripTrailingMake keeps clean Item Master names without trailing (MAKE) or serial numbers', () => {
  assert.equal(stripTrailingMake('1. MCB 16A 2P C-Curve (Schneider)', 'Schneider'), 'MCB 16A 2P C-Curve');
  assert.equal(stripTrailingMake('02) Contactor 25A 230V (SIEMENS)', 'Siemens'), 'Contactor 25A 230V');
  // Technical bracket that is NOT the make must be preserved
  assert.equal(stripTrailingMake('SS 304 Hex Bolt (Full Thread)', 'Unbrako'), 'SS 304 Hex Bolt (Full Thread)');
});

test('cleanHsn and cleanGstPct validate Indian GST codes and slabs accurately', () => {
  assert.equal(cleanHsn('8536 20 10'), '85362010');
  assert.equal(cleanHsn('8536'), '8536');
  assert.equal(cleanHsn('12'), '');
  assert.equal(cleanGstPct('18%'), 18);
  assert.equal(cleanGstPct(5), 5);
  assert.equal(cleanGstPct(17), null);
});

test('parseVisionRequisition preserves exact decimal quantities, flags low-confidence handwriting, and parses Indian DD/MM/YYYY dates', () => {
  const parsed = parseVisionRequisition({
    header: {
      referenceNo: 'IND-2026-042',
      requisitionDate: '29/12/2026',
      requiredBy: '05-01-2027',
      priority: 'urgent',
      department: 'Panel Assembly',
      remarks: 'For HT Panel bay 2',
    },
    lines: [
      {
        lineNo: 1,
        name: '1. MCB 16A 2P C-Curve (Schneider)',
        specification: '16A, 2P, 10kA, DIN rail',
        make: 'Schneider',
        catalogueNo: 'A9N1P16C',
        quantity: 24,
        qtyRaw: '24 Nos',
        qtyConfidence: 'high',
        uom: 'Pcs',
        suggestedHsn: '853620',
        suggestedGstPct: 18,
        suggestedType: 'RAW',
      },
      {
        lineNo: 2,
        name: 'Copper Flexible Wire 2.5 Sq.mm Red',
        specification: '1100V FR-LSH',
        make: 'Polycab',
        quantity: '12.5',
        qtyRaw: '12.5 mtrs',
        qtyConfidence: 'medium',
        uom: '',
        suggestedHsn: '8544',
        suggestedGstPct: 18,
      },
      {
        lineNo: 3,
        name: 'Unreadable smudge item',
        quantity: 0,
        qtyRaw: '?',
        qtyConfidence: 'high',
      },
    ],
  });

  assert.equal(parsed.header.requisitionDate, '2026-12-29');
  assert.equal(parsed.header.requiredBy, '2027-01-05');
  assert.equal(parsed.header.priority, 'URGENT');
  assert.equal(parsed.lines.length, 3);

  // Line 1: stripped serial & trailing (Schneider), canonical UOM NOS, high confidence
  assert.equal(parsed.lines[0].name, 'MCB 16A 2P C-Curve');
  assert.equal(parsed.lines[0].make, 'Schneider');
  assert.equal(parsed.lines[0].quantity, 24);
  assert.equal(parsed.lines[0].uomHint, 'NOS');
  assert.equal(parsed.lines[0].needsQtyReview, false);

  // Line 2: decimal preserved, UOM extracted from qtyRaw ("12.5 mtrs" -> MTR), medium flagged
  assert.equal(parsed.lines[1].quantity, 12.5);
  assert.equal(parsed.lines[1].uomHint, 'MTR');
  assert.equal(parsed.lines[1].needsQtyReview, true);

  // Line 3: missing quantity forced to low confidence + review flag
  assert.equal(parsed.lines[2].quantity, 0);
  assert.equal(parsed.lines[2].qtyConfidence, 'low');
  assert.equal(parsed.lines[2].needsQtyReview, true);
});

test('hasDimensionConflict strictly separates electrical ratings, metric sizes, and SS grades', () => {
  assert.equal(hasDimensionConflict('MCB 16A 2P C-Curve', 'MCB 32A 2P C-Curve'), true);
  assert.equal(hasDimensionConflict('MCB 16A 2P C-Curve', 'MCB 16A 4P C-Curve'), true);
  assert.equal(hasDimensionConflict('SS 304 Hex Bolt M8 x 40mm', 'SS 304 Hex Bolt M10 x 40mm'), true);
  assert.equal(hasDimensionConflict('SS 304 Sheet 2mm', 'SS 316 Sheet 2mm'), true);
  assert.equal(hasDimensionConflict('MCB 16A 2P C-Curve 10kA', 'MCB 16A 2P C-Curve 10kA'), false);
});

test('matchLineToMaster matches by SKU, catalogue no., exact name, and NEVER confuses ratings or Product Master items', () => {
  // Tier 1: Exact SKU
  const skuMatch = matchLineToMaster({ itemCode: 'RM-ELE-0016', name: 'MCB' }, ITEMS);
  assert.equal(skuMatch.method, 'EXACT_SKU');
  assert.equal(skuMatch.matchedItem._id, ITEMS[0]._id);

  // Tier 2: Catalogue No + Make
  const catMatch = matchLineToMaster({ name: 'Double pole breaker', catalogueNo: 'A9N1P32C', make: 'Schneider' }, ITEMS);
  assert.equal(catMatch.method, 'CATALOGUE_NO');
  assert.equal(catMatch.matchedItem._id, ITEMS[1]._id);

  // Dimension safety: 63A MCB MUST NOT auto-match 16A or 32A MCB!
  const wrongAmp = matchLineToMaster({ name: 'MCB 63A 2P C-Curve 10kA', specification: '63A, 2 Pole', make: 'Schneider' }, ITEMS);
  assert.equal(wrongAmp.matchedItem, null);
  assert.equal(wrongAmp.method, 'UNMATCHED');

  // Metric fastener safety: M10 bolt MUST NOT auto-match M8 bolt!
  const wrongBolt = matchLineToMaster({ name: 'SS 304 Hex Bolt M10 x 40mm', specification: 'M10' }, ITEMS);
  assert.equal(wrongBolt.matchedItem, null);

  // Product Master items (isProduct: true) MUST be excluded from Store PR material matching
  const fgAttempt = matchLineToMaster({ itemCode: 'FG-TRF-0100', name: '100 kVA Distribution Transformer' }, ITEMS);
  assert.equal(fgAttempt.matchedItem, null);
});

test('buildNewItemDraft constructs an ERP-standard Item Master draft with UOM, MaterialGroup, HSN, and Tax', () => {
  const draft = buildNewItemDraft(
    {
      name: '2. MCB 63A 4P C-Curve 10kA (L&T)',
      specification: '63A, 4 Pole, 415V AC, 10kA breaking capacity',
      make: 'L&T',
      catalogueNo: 'BB40630C',
      uomHint: 'PCS',
      suggestedHsn: '8536 20',
      suggestedGstPct: 18,
      suggestedType: 'RAW',
      suggestedMaterialGroupHint: 'SWITCHGEAR',
    },
    { uoms: UOMS, groups: GROUPS, taxes: TAXES },
  );

  assert.equal(draft.name, 'MCB 63A 4P C-Curve 10kA');
  assert.equal(draft.catalogueMake, 'L&T');
  assert.equal(draft.catalogueNo, 'BB40630C');
  assert.equal(draft.uom, UOMS[0]._id);
  assert.equal(draft.materialGroup, GROUPS[0]._id); // Electrical & Switchgear
  assert.equal(draft.hsnSac, '853620');
  assert.equal(draft.tax, TAXES[2]._id); // GST 18%
  assert.equal(draft.type, 'RAW');
  assert.match(draft.description, /Make: L&T/);
  assert.match(draft.description, /Cat\. no\.: BB40630C/);

  // Standalone resolvers sanity check
  assert.equal(resolveUomId('mtrs', UOMS), UOMS[2]._id);
  assert.equal(resolveMaterialGroupId('FASTENERS', 'M10 bolt', GROUPS), GROUPS[1]._id);
  assert.equal(resolveTaxId(12, TAXES), TAXES[1]._id);
});

test('readRequisitionPhotoVision falls back to secondary Groq Vision model on 404 and parses JSON cleanly', async () => {
  const prevKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'gsk_test_mock_key';
  const calls = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.model);
    if (calls.length === 1) {
      return {
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ error: { message: 'model not found' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                header: { priority: 'HIGH', department: 'Store' },
                lines: [{ lineNo: 1, name: 'MCB 16A 2P', quantity: 10, uom: 'NOS', qtyConfidence: 'high' }],
              }),
            },
          },
        ],
      }),
    };
  };

  try {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const res = await readRequisitionPhotoVision(jpg, 'image/jpeg', {
      fetchImpl: mockFetch,
      sleep: async () => {},
      model: 'custom/missing-vision-model',
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0], 'custom/missing-vision-model');
    assert.equal(res.parsed.lines.length, 1);
    assert.equal(res.parsed.lines[0].quantity, 10);
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
  }
});

test('documentMail requisitionState & requisitionDetailsHtml validate status and render clean HTML without prices', () => {
  assert.equal(requisitionState({ number: 'PR/2026/001', status: 'CANCELLED', lines: [{}] }).sendable, false);
  assert.equal(requisitionState({ number: 'PR/2026/001', status: 'PENDING_APPROVAL', lines: [] }).sendable, false);
  assert.equal(requisitionState({ number: 'PR/2026/001', status: 'PENDING_APPROVAL', lines: [{}] }).sendable, true);

  const html = requisitionDetailsHtml({
    number: 'PR/2026/0099',
    date: '2026-12-29T00:00:00Z',
    priority: 'HIGH',
    department: 'Panel Shop',
    assignment: { toName: 'Rahul Sharma', note: 'Need quotes by evening' },
    createdBy: { name: 'Store Keeper' },
    lines: [
      {
        quantity: 25,
        uom: { code: 'NOS' },
        remarks: 'Urgent',
        item: {
          sku: 'RM-ELE-0016',
          name: 'MCB 16A 2P C-Curve 10kA',
          specifications: '16A 2P 10kA',
          catalogueMake: 'Schneider',
          hsnSac: '853620',
        },
      },
    ],
  });

  assert.match(html, /PR\/2026\/0099/);
  assert.match(html, /Rahul Sharma/);
  assert.match(html, /RM-ELE-0016/);
  assert.match(html, /MCB 16A 2P C-Curve 10kA/);
  assert.match(html, /853620/);
  assert.match(html, /25/);
});

test('freeQtyOf always returns a finite number from availableQtyMany objects and never NaN or an object', () => {
  assert.equal(freeQtyOf({ quantity: 0, reserved: 0, free: 0 }), 0);
  assert.equal(freeQtyOf({ quantity: 25, reserved: 5, free: 20 }), 20);
  assert.equal(freeQtyOf({ quantity: 10.5, reserved: 2.25 }), 8.25);
  assert.equal(freeQtyOf(14), 14);
  assert.equal(freeQtyOf(null), 0);
  assert.equal(freeQtyOf(undefined), 0);
  assert.equal(freeQtyOf({}), 0);
  assert.equal(typeof freeQtyOf({ quantity: 5, reserved: 1, free: 4 }), 'number');
  assert.equal(Number.isNaN(freeQtyOf({ free: 'bad' })), false);
});

test('resolveDepartmentId resolves valid Department ObjectIds and rejects unmatched text cleanly', () => {
  const depts = [
    { _id: '507f1f77bcf86cd799439041', code: 'PNL', name: 'Panel Assembly', isActive: true },
    { _id: '507f1f77bcf86cd799439042', code: 'STR', name: 'Store & Inventory', isActive: true },
  ];
  assert.equal(resolveDepartmentId('507f1f77bcf86cd799439041', depts), '507f1f77bcf86cd799439041');
  assert.equal(resolveDepartmentId('PNL', depts), '507f1f77bcf86cd799439041');
  assert.equal(resolveDepartmentId('Panel Assembly', depts), '507f1f77bcf86cd799439041');
  assert.equal(resolveDepartmentId('Store', depts), '507f1f77bcf86cd799439042');
  assert.equal(resolveDepartmentId('Unknown External Dept', depts), '');
});

test('parseVisionRequisition reconciles quantity vs qtyRaw mismatch and validates imageRotationNeeded', () => {
  const parsed = parseVisionRequisition({
    header: { imageRotationNeeded: 90 },
    lines: [
      {
        lineNo: 3,
        name: 'Toughened Glass',
        specification: '350 x 645 x 235 x 5 x 5 x 2',
        quantity: 2,
        qtyRaw: '4 Nos',
        qtyConfidence: 'high',
        uom: 'NOS',
      },
    ],
  });
  assert.equal(parsed.header.imageRotationNeeded, 90);
  assert.equal(parsed.lines[0].quantity, 4);
  assert.equal(parsed.lines[0].qtyMismatch, true);
  assert.equal(parsed.lines[0].qtyConfidence, 'low');
  assert.equal(parsed.lines[0].needsQtyReview, true);

  const html = requisitionDetailsHtml({
    number: 'PR/2026/0100',
    department: { code: 'PNL', name: 'Panel Assembly' },
    lines: [{ quantity: 4, uom: { code: 'NOS' }, item: { sku: 'RM-AST-0002', name: 'Toughened Glass' } }],
  });
  assert.match(html, /PNL — Panel Assembly/);
  assert.doesNotMatch(html, /\[object Object\]/);
});

