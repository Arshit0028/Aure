import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGrid, computeTotals, isZeroRateQuote } from '../../src/services/comparisons/parseSheet.js';
import { awardProblems, awardScope, poLinesOf, quotedPairs } from '../../src/services/comparisons/comparisons.js';
import { cleanHsn, hsnCodesMatch, evaluateHsnResult, checkItemsHsn, clearHsnCache } from '../../src/services/comparisons/hsnCheck.js';

test('HSN normalization and 4-digit GST heading matching work accurately', () => {
  assert.equal(cleanHsn(' 8536 20 10 '), '85362010');
  assert.equal(cleanHsn('8536.90'), '853690');
  assert.equal(cleanHsn('85A'), '');
  assert.equal(cleanHsn('123'), '');
  assert.equal(hsnCodesMatch('8536', '85362010'), true);
  assert.equal(hsnCodesMatch('853620', '853690'), true);
  assert.equal(hsnCodesMatch('850431', '853620'), false);
});

test('evaluateHsnResult classifies VERIFIED, MISMATCH, SUGGESTED, SHEET, and UNCHECKED deterministically', () => {
  assert.equal(evaluateHsnResult({ currentHsn: '853620', suggestedHsn: '85362010' }).status, 'VERIFIED');
  assert.equal(evaluateHsnResult({ currentHsn: '8504', suggestedHsn: '853620' }).status, 'MISMATCH');
  assert.equal(evaluateHsnResult({ currentHsn: '', suggestedHsn: '853620' }).status, 'SUGGESTED');
  assert.equal(evaluateHsnResult({ currentHsn: '', sheetHsn: '854449', suggestedHsn: '' }).status, 'SHEET');
  assert.equal(evaluateHsnResult({ currentHsn: '', sheetHsn: '', suggestedHsn: '' }).status, 'UNCHECKED');
});

test('checkItemsHsn verifies master HSN, flags mismatches, auto-suggests blank HSN, caches, and degrades gracefully', async () => {
  clearHsnCache();
  const prevKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-key';
  let calls = 0;

  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'openai/gpt-oss-120b',
        choices: [{
          message: {
            content: JSON.stringify({
              items: [
                { idx: 0, hsn: '85362010', gstRate: 18, confidence: 'HIGH', reason: '8536: Circuit breakers (ACB/MCCB)' },
                { idx: 1, hsn: '85369090', gstRate: 18, confidence: 'HIGH', reason: '8536: Electrical switchgear accessories' },
                { idx: 2, hsn: '85043100', gstRate: 18, confidence: 'HIGH', reason: '8504: Auxiliary transformer' },
              ],
            }),
          },
        }],
      }),
    };
  };

  try {
    const items = [
      { key: '0:0', description: '1000A TP ACB', uom: 'NOS', currentHsn: '853620' },
      { key: '0:1', description: 'Phase Spreader Set', uom: 'NOS', currentHsn: '8504' }, // wrong chapter!
      { key: '0:2', description: '1500VA Auxiliary Transformer', uom: 'NOS', currentHsn: '' }, // blank -> auto-suggested
      { key: '0:3', description: '1500VA Auxiliary Transformer', uom: 'NOS', currentHsn: '' }, // duplicate -> deduplicated
    ];
    const first = await checkItemsHsn(items, { fetchImpl: mockFetch, forceEnabled: true });
    assert.equal(calls, 1, 'duplicate descriptions share one Groq lookup');
    assert.equal(first.summary.enabled, true);
    assert.equal(first.summary.verified, 1);
    assert.equal(first.summary.mismatches, 1);
    assert.equal(first.summary.suggested, 2);
    assert.equal(first.results.get('0:0').status, 'VERIFIED');
    assert.equal(first.results.get('0:1').status, 'MISMATCH');
    assert.equal(first.results.get('0:1').suggestedHsn, '85369090');
    assert.equal(first.results.get('0:2').status, 'SUGGESTED');
    assert.equal(first.results.get('0:2').suggestedHsn, '85043100');

    // Second call hits cache — zero Groq HTTP calls
    const second = await checkItemsHsn(items, { fetchImpl: mockFetch, forceEnabled: true });
    assert.equal(calls, 1, 'cached items do not re-hit Groq AI');
    assert.equal(second.summary.cached, 3);
    assert.equal(second.results.get('0:2').cached, true);

    // Graceful degradation on API outage — never throws or blocks comparison upload
    clearHsnCache();
    const brokenFetch = async () => ({ ok: false, status: 502, text: async () => 'upstream error' });
    const fallback = await checkItemsHsn(
      [{ key: '0:0', description: 'Copper Busbar', uom: 'KG', currentHsn: '', sheetHsn: '740710' }],
      { fetchImpl: brokenFetch, forceEnabled: true },
    );
    assert.equal(fallback.summary.enabled, true);
    assert.ok(fallback.summary.error);
    assert.equal(fallback.results.get('0:0').status, 'SHEET');
    assert.equal(fallback.results.get('0:0').suggestedHsn, '740710');
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
    clearHsnCache();
  }
});

test('zero-rate items in uploaded sheet pass without error and are omitted from PO lines', () => {
  const sheet = parseGrid([
    [null, null, null, null, null, 'ABB India', null, 'Eaton Power', null],
    ['S.No', 'Description', 'HSN', 'Qty', 'UOM', 'Quoted price', 'Total', 'Quoted price', 'Total'],
    [1, '1000A ACB', '853620', 2, 'NOS', 100000, 200000, 105000, 210000],
    [2, 'Optional Spare Shroud', '853690', 4, 'NOS', 0, 0, 500, 2000],
    [3, 'Control MCB 6A', '853620', 10, 'NOS', 150, 1500, 0, 0],
    [null, 'Total of Basic Price', null, null, null, null, 201500, null, 212000],
  ]);

  assert.equal(sheet.lines.length, 3);
  assert.equal(sheet.lines[0].sheetHsn, '853620');
  assert.equal(sheet.lines[1].sheetHsn, '853690');

  // Explicit 0 preserved as rate: 0 for V1 on line 2 and V2 on line 3
  const v1Line2 = sheet.lines[1].quotes.find((q) => q.vendor === 'V1');
  const v2Line3 = sheet.lines[2].quotes.find((q) => q.vendor === 'V2');
  assert.equal(isZeroRateQuote(v1Line2), true);
  assert.equal(isZeroRateQuote(v2Line3), true);

  // Totals compute cleanly without error, counting zero-rate lines separately
  const totals = computeTotals(sheet);
  assert.equal(totals.vendors.V1.basic, 201500);
  assert.equal(totals.vendors.V1.quotedLines, 2);
  assert.equal(totals.vendors.V1.zeroRateLines, 1);
  assert.equal(totals.vendors.V1.complete, true);
  assert.equal(totals.l1, 'V1');

  // Wire up master IDs and verify awardProblems, quotedPairs, awardScope, and poLinesOf
  sheet.vendors[0].supplier = 'sup-abb';
  sheet.vendors[1].supplier = 'sup-eaton';
  sheet.lines.forEach((l, i) => { l._id = `line-${i + 1}`; l.item = `item-${i + 1}`; });

  assert.deepEqual(awardProblems(sheet, 'V1'), []);
  assert.deepEqual(awardProblems(sheet, 'V2'), []);

  // Zero-rate items are never added to Item.approvedSuppliers
  const pairs = quotedPairs(sheet);
  assert.equal(pairs.some((p) => p.item === 'item-2' && p.supplier === 'sup-abb'), false);
  assert.equal(pairs.some((p) => p.item === 'item-3' && p.supplier === 'sup-eaton'), false);
  assert.equal(pairs.length, 4);

  // Raising PO for V1 omits line 2 (rate 0) cleanly with zero error
  const awardedV1 = { ...sheet, award: { vendor: 'V1' } };
  const scopeV1 = awardScope(awardedV1);
  assert.deepEqual(scopeV1.lines.map((l) => [l.item, l.rate]), [
    ['item-1', 100000],
    ['item-3', 150],
  ]);
  assert.equal(scopeV1.skippedZeroRate.length, 1);
  assert.equal(scopeV1.skippedZeroRate[0].description, 'Optional Spare Shroud');
  assert.equal(poLinesOf(awardedV1).length, 2);

  // Raising PO for V2 omits line 3 (rate 0) cleanly with zero error
  const awardedV2 = { ...sheet, award: { vendor: 'V2' } };
  const scopeV2 = awardScope(awardedV2);
  assert.deepEqual(scopeV2.lines.map((l) => [l.item, l.rate]), [
    ['item-1', 105000],
    ['item-2', 500],
  ]);
  assert.equal(scopeV2.skippedZeroRate.length, 1);

  // A supplier whose EVERY line is 0 still cannot create an empty ₹0 PO
  const allZero = {
    vendors: [{ key: 'V1', name: 'Zero Vendor', supplier: 'sup-zero' }],
    lines: [{ _id: 'z1', description: 'Free sample', quantity: 1, uom: 'NOS', item: 'item-z', quotes: [{ vendor: 'V1', rate: 0, total: 0 }] }],
    award: { vendor: 'V1' },
  };
  assert.match(awardProblems(allZero, 'V1').join(' '), /At least one priced line is required/);
  assert.throws(() => awardScope(allZero), /At least one priced line is required/);
});
