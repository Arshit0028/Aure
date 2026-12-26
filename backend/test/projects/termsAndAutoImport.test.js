import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractPackageTerms, sanitizeTerms } from '../../src/modules/projects/termsExtractor.js';
import { combineTender } from '../../src/modules/projects/tenderPackage.js';
import { prepareTender } from '../../src/modules/projects/tenderTables.js';
import { normalizeRows } from '../../src/modules/projects/policy.js';
import { signInspection, verifySourceReview } from '../../src/modules/projects/sourceReview.js';
import { readVisionPage } from '../../src/modules/projects/groqVisionImport.js';
import { autoResolveDuplicatePoints, renumberDuplicatePoints } from '../../../frontend/src/pages/projects/annexure.js';
import { autoPrepareDraftRows, autoCoverageReview, autoTotalsNote, inferRowUom } from '../../../frontend/src/pages/projects/tenderReview.js';

describe('Tender PDF Terms & Conditions extraction and categorization', () => {
  it('separates and categorizes T&C clauses across multiple PDFs without mixing in BOQ lines', () => {
    const parts = [
      {
        name: 'LOA-2026-01.pdf',
        role: 'AWARD',
        result: {
          method: 'LOCAL',
          rows: [],
          warnings: [],
          totals: [],
          metadata: { clientName: 'UPPTCL', awardNo: 'LOA-2026-01' },
          coverage: [{ name: 'PDF page 1', rows: 0, extracted: 0, unmapped: 0, tableDetected: false }],
          sheets: [
            {
              name: 'PDF page 1',
              rawText: [
                'LETTER OF AWARD',
                'TERMS AND CONDITIONS',
                '1. Payment Terms: 90% payment shall be released within 30 days against RA bill and 10% after commissioning.',
                '2. Performance Bank Guarantee: Contractor shall furnish PBG of 10% of contract value valid for 18 months.',
                '3. Liquidated Damages: Delay penalty @ 0.5% per week subject to maximum 5% of delayed portion.',
                '4. Completion Period: Entire work shall be completed within 9 months from date of LOA.',
                '5. Taxes & GST: GST @ 18% extra as applicable; prices are firm during contract period.',
                '6. Defect Liability Period: Warranty period shall be 24 months from date of commissioning.',
                '7. Inspection & Testing: Pre-dispatch inspection and type test reports shall be approved before dispatch.',
              ].join('\n'),
            },
          ],
        },
      },
      {
        name: 'Annexure-I-BOQ.pdf',
        role: 'SCHEDULE',
        result: {
          method: 'LOCAL',
          declaredTotal: '150000.00',
          declaredTax: '27000.00',
          warnings: [],
          totals: [],
          metadata: {},
          rows: [
            { point: '1', description: 'RCC M25 foundation', uom: 'CUM', quantity: '10', rate: '15000', amount: '150000.00', kind: 'WORK', source: 'PDF page 1 / row 2' },
          ],
          coverage: [
            { name: 'PDF page 1', rows: 1, extracted: 1, unmapped: 0, tableDetected: true },
            { name: 'PDF page 2', rows: 0, extracted: 0, unmapped: 0, tableDetected: false },
          ],
          sheets: [
            {
              name: 'PDF page 1',
              rawText: '1 RCC M25 foundation CUM 10 15000 150000.00\nSub Total 150000.00',
            },
            {
              name: 'PDF page 2',
              rawText: [
                'SPECIAL CONDITIONS OF CONTRACT',
                '1. Safety & Statutory Compliance: Contractor shall comply with ESIC, EPF and site safety norms.',
                '2. Arbitration & Jurisdiction: All disputes shall be settled by arbitration subject to Delhi courts jurisdiction.',
              ].join('\n'),
            },
          ],
        },
      },
    ];

    const combined = combineTender(parts, 'a'.repeat(64));
    assert.ok(Array.isArray(combined.termsAndConditions));
    assert.ok(combined.termsAndConditions.length >= 9, `expected >=9 clauses, got ${combined.termsAndConditions.length}`);

    const cats = new Set(combined.termsAndConditions.map(t => t.category));
    for (const expected of ['PAYMENT', 'BG_SECURITY', 'LD_PENALTY', 'DELIVERY', 'TAXES_GST', 'WARRANTY_DLP', 'INSPECTION_QC', 'SCOPE_RESPONSIBILITY', 'GENERAL']) {
      assert.ok(cats.has(expected), `missing category ${expected}`);
    }
    // Numeric BOQ line must not leak into T&Cs
    assert.ok(!combined.termsAndConditions.some(t => /RCC M25 foundation/i.test(t.text)));
    // Source counts tracked separately per PDF
    assert.ok(combined.termsSummary.bySource.S1 >= 7);
    assert.ok(combined.termsSummary.bySource.S2 >= 2);
    // Non-BOQ T&C pages are marked on coverage
    const tcPageCov = combined.coverage.find(c => c.name === 'S2 / PDF page 2');
    assert.equal(tcPageCov?.isTermsPage, true);
  });

  it('sanitizes and deduplicates submitted T&C records safely', () => {
    const cleaned = sanitizeTerms([
      { category: 'PAYMENT', clauseNo: '1', title: 'Payment', text: '90% against delivery within 30 days', sourceId: 'S1', sourceName: 'LOA.pdf', page: 'PDF page 1' },
      { category: 'PAYMENT', clauseNo: '1', title: 'Payment', text: '90% against delivery within 30 days', sourceId: 'S1', sourceName: 'LOA.pdf', page: 'PDF page 1' },
      { category: 'UNKNOWN_CAT', text: 'Force majeure applies to both parties.', sourceId: 'S2' },
      { category: 'GENERAL', text: 'bad' }, // too short (<5)
    ]);
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[0].category, 'PAYMENT');
    assert.equal(cleaned[1].category, 'GENERAL');
    assert.ok(cleaned[0].id.startsWith('TC-'));
  });
});

describe('Zero-manual-review autoPrepareDraftRows & autoCoverageReview', () => {
  it('reconciles rounded rates, preserves duplicate tender items, infers units, and resolves OCR flags with zero data loss', () => {
    const rawRows = [
      // Rounded rate -> must preserve exact printed amount & PRINTED_AMOUNT rateBasis
      { point: '1', description: 'Install test fixture', uom: 'NOS', quantity: '1000', rate: '70.73', amount: '70733.95', kind: 'WORK', source: 'PDF page 1 / row 2' },
      // Duplicate repeating tender point -> must be preserved and renumbered cleanly
      { point: '1', description: 'Supply XLPE armoured cable 3C x 240 sqmm', uom: '', quantity: '250', rate: '1200', amount: '300000.00', kind: 'PRODUCT', source: 'PDF page 1 / row 3', scanConflict: true },
      // Missing rate, exact amount given + sub-item check -> must reconcile rate & verify sub-item
      { point: '14(a)', description: 'RCC M25 foundation concrete work', uom: '', quantity: '10', rate: '', amount: '85500.00', kind: 'WORK', source: 'PDF page 1 / row 4', referenceCheck: true, referenceHint: 'Under heading 44' },
      // Pure unpriced section heading accidentally extracted -> must be dropped cleanly
      { point: 'A', description: 'SECTION B - ELECTRICAL WORKS', uom: '', quantity: '', rate: '', amount: '', kind: 'WORK', source: 'PDF page 1 / row 5' },
      // Explicit material takeoff child row -> must be kept
      { point: 'M1', parent: '1', description: 'GI fastener kit', uom: 'SET', quantity: '50', rate: '', amount: '', kind: 'MATERIAL', source: 'PDF page 1 / row 6' },
    ];

    const { rows, autoRenumbered } = autoPrepareDraftRows(rawRows, {
      autoResolveDuplicatePoints,
      renumberDuplicatePoints,
      defaultSource: 'PDF page 1',
    });

    assert.equal(rows.length, 4); // heading dropped, all 4 real lines preserved
    assert.equal(rows[0].rateBasis, 'PRINTED_AMOUNT');
    assert.equal(rows[0].rate, '70.73');
    assert.equal(rows[0].amount, '70733.95');
    assert.notEqual(rows[1].point, rows[0].point); // duplicate preserved with unique code
    assert.ok(autoRenumbered >= 1);
    assert.equal(rows[1].uom, 'MTR'); // cable unit inferred
    assert.equal(rows[1].scanVerified, true);
    assert.equal(rows[2].point, '44(a)'); // sub-item prefix fixed
    assert.equal(rows[2].pointVerified, true);
    assert.equal(rows[2].uom, 'CUM'); // RCC concrete unit inferred
    assert.equal(rows[2].rate, '8550'); // reconciled to exact printed amount
    assert.equal(rows[3].parent, '1'); // child material row preserved
    assert.equal(inferRowUom('Supply of 11kV Vacuum Circuit Breaker'), 'NOS');
  });

  it('builds complete truthful server coverageReview and totalsNote without manual inputs', () => {
    const inspection = {
      declaredTotal: '70733.95',
      declaredTax: '12732.11',
      coverage: [
        { name: 'S1 / Schedule', extracted: 1, tableDetected: true, uncertainSections: 0, role: 'SCHEDULE' },
        { name: 'S2 / Award', extracted: 0, tableDetected: false, uncertainSections: 0, role: 'AWARD' },
        { name: 'S1 / PDF page 4', extracted: 0, tableDetected: false, uncertainSections: 0, role: 'SCHEDULE', isTermsPage: true },
      ],
    };
    const rows = [{ point: 'S1-A1', source: 'S1 / Schedule / row 2', amount: '70733.95' }];
    const { coverageReview, unlinked } = autoCoverageReview(inspection, rows);

    assert.equal(unlinked, 0);
    assert.equal(coverageReview.length, 3);
    assert.equal(coverageReview[0].count, 1);
    assert.equal(coverageReview[0].reason, '');
    assert.ok(coverageReview[1].reason.includes('Award reference'));
    assert.ok(coverageReview[2].reason.includes('Terms & Conditions'));

    assert.equal(autoTotalsNote(inspection, { taxComplete: true }, '70733.95', '12732.11'), '');
    assert.ok(autoTotalsNote(inspection, { taxComplete: true }, '70800.00', '12732.11').length >= 5);
    assert.ok(extractPackageTerms([]).terms.length === 0);
  });

  it('never pollutes declaredTotal with GST-inclusive grand totals (HPSEBL crore-scale schedule) and propagates GST cleanly', () => {
    const d = prepareTender([
      {
        name: 'PDF page 1',
        page: 1,
        rows: [
          ['S. No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
          ['1', 'Supply & Erection of 66/11 kV 2x20 MVA Substation', 'LOT', '1', '217844013.70', '217844013.70'],
          ['', 'Add GST @ 18%', '', '', '', '39211922.47'],
          ['', 'Total (Rs.)', '', '', '', '257055936.00'],
        ],
      },
    ]);
    // Must NOT pick 257055936.00 (GST-inclusive grand total) as pre-tax subtotal!
    assert.equal(d.declaredTotal, '217844013.70');
    assert.equal(d.declaredTax, '39211922.47');
    assert.equal(d.rows[0].gst, '18');

    // Explicit "Total (with GST)" must classify as grand, not subtotal
    const d2 = prepareTender([
      {
        name: 'PDF page 1',
        page: 1,
        rows: [
          ['S. No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
          ['1', 'Civil work', 'CUM', '100', '1000', '100000.00'],
          ['', 'Sub Total', '', '', '', '100000.00'],
          ['2', 'Supply work', 'NOS', '200', '1000', '200000.00'],
          ['', 'Sub Total', '', '', '', '200000.00'],
          ['', 'Sub Total', '', '', '', '300000.00'],
          ['', 'Total (with GST)', '', '', '', '354000.00'],
        ],
      },
    ]);
    assert.equal(d2.declaredTotal, '300000.00');
  });

  it('sanitizes 3-decimal PDF amounts, scientific-notation tiny rates, long sources, and garbage HSN/GST to pass normalizeRows & verifySourceReview with zero errors', () => {
    const covName = 'S1 / PDF page 12 (Groq Vision)';
    const rawRows = [
      // 3-decimal printed amount & currency prefix -> rounded cleanly to exact paise
      { point: '1', description: 'Heavy transformer supply', uom: 'NOS', quantity: '1', rate: '₹ 74,35,538.533/-', amount: '₹ 74,35,538.533/-', hsnSac: 'N/A', gst: '18%', source: covName + ' / ' + 'x'.repeat(240) },
      // Tiny rate that would format as 1e-7 in JS String(Number(...)) -> formatted cleanly as decimal
      { point: '2', description: 'Micro wire consumables', uom: 'MTR', quantity: '100000', rate: '', amount: '0.01', gst: 'bad-gst', source: 'unmatched-source' },
      // >6 decimal quantity -> clamped cleanly to 6 decimals and reconciled
      { point: '3', description: 'Earthwork excavation in hard soil', uom: '   ', quantity: '12.3456789', rate: '100', amount: '1234.57', source: covName + ' / table row 9' },
    ];

    const { rows } = autoPrepareDraftRows(rawRows, {
      autoResolveDuplicatePoints,
      renumberDuplicatePoints,
      defaultSource: covName,
      coverageNames: [covName],
    });

    assert.equal(rows.length, 3);
    assert.equal(rows[0].amount, '7435538.53');
    assert.equal(rows[0].hsnSac, '');
    assert.equal(rows[0].gst, '18');
    assert.ok(rows[0].source.length <= 280);
    assert.ok(!/e/i.test(rows[1].rate), `rate must not use scientific notation: ${rows[1].rate}`);
    assert.equal(rows[1].gst, '');
    assert.equal(rows[2].uom, 'CUM');

    // Must pass strict backend policy normalizeRows AND verifySourceReview with zero errors!
    const normalized = normalizeRows(rows);
    assert.equal(normalized.length, 3);
    assert.equal(normalized[0].amount, 743553853);

    const sourceHash = 'b'.repeat(64);
    const inspection = {
      sourceHash,
      declaredTotal: '₹ 25,71,58,625.00',
      declaredTax: '3,92,11,922.47',
      coverage: [{ name: covName, extracted: 3, tableDetected: true, uncertainSections: 0, visionReview: false }],
    };
    const receipt = signInspection(inspection, 'plant-nils');
    const { coverageReview, unlinked } = autoCoverageReview(inspection, rows);
    assert.equal(unlinked, 0);
    const finalTotal = (normalized.reduce((s, r) => s + r.amount, 0) / 100).toFixed(2);
    const totalsNote = autoTotalsNote(inspection, { taxComplete: false }, finalTotal, '');
    assert.ok(totalsNote.length >= 5);

    const verified = verifySourceReview({
      body: { receipt, rows, coverageReview, declaredTotal: finalTotal, declaredTax: '', totalsNote },
      plant: 'plant-nils',
      sourceHash,
    });
    assert.equal(verified.coverage[0].count, 3);
  });

  it('readVisionPage falls back to next Groq vision model on HTTP 400 before dropping to local OCR', async () => {
    const calledModels = [];
    const mockRequest = async (_url, init) => {
      const parsedBody = JSON.parse(init.body);
      calledModels.push(parsedBody.model);
      if (calledModels.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'unsupported param' } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: 'stop',
            message: { content: JSON.stringify({ lines: ['BOQ Schedule'], headers: ['Point', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'], rows: [['1', 'Steel work', 'MT', '2', '50000', '100000']] }) },
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const result = await readVisionPage(Buffer.from('fake-jpeg'), 'gsk_test_key', {
      request: mockRequest,
      sleep: async () => {},
    });
    assert.equal(calledModels.length, 2);
    assert.equal(calledModels[0], 'qwen/qwen3.8-27b');
    assert.equal(calledModels[1], 'meta-llama/llama-4-maverick-17b-128e-instruct');
    assert.equal(result.rows.length, 2);
  });
});
