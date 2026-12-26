import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractPackageTerms, sanitizeTerms } from '../../src/modules/projects/termsExtractor.js';
import { combineTender } from '../../src/modules/projects/tenderPackage.js';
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
});
