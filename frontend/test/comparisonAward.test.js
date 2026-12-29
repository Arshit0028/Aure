import test from 'node:test';
import assert from 'node:assert/strict';
import { awardProblems, computeTotals, isZeroRate, withQuote } from '../src/pages/purchase/comparisonShared.js';

test('award keeps distinct prices for one SKU and still checks missing rates and units', () => {
  const lines=[50,20].map((rate,i)=>({
    item:'same', uom:'NOS', quantity:i+2, description:'Variant '+i,
    quotes:[{vendor:'V1',rate}]
  }));
  const c={vendors:[{key:'V1',supplier:'approved'}], lines};
  assert.deepEqual(awardProblems(c,'V1'),[]);
  lines[1].lotHeading='Accessories';
  assert.deepEqual(awardProblems(c,'V1'),[]);
  assert.equal(computeTotals(c).vendors.V1.basic,160);
  lines[1].uom='KG';
  assert.match(awardProblems(c,'V1')[0],/Rows 1 and 2/);
  lines[1].quotes=[];
  assert.match(awardProblems(c,'V1')[0],/No rate/);
});

test('only explicitly included items count towards coverage at zero',()=>{
  const c={vendors:[{key:'V', supplier:'s'}],lines:[{item:'a',quantity:1,quotes:[{vendor:'V',rate:10}]},
    {item:'b',quantity:2,quotes:[{vendor:'V',rate:0,offer:'Kit INCLUDED',included:true}]}]};
  assert.equal(computeTotals(c).vendors.V.complete,true);
  assert.deepEqual(awardProblems(c,'V'),[]);
  c.lines[1].quotes[0].included=false;
  assert.equal(computeTotals(c).vendors.V.complete,false);
  assert.match(awardProblems(c,'V')[0],/No rate/);
});

test('explicit zero-rate items pass without error and do not count as priced value', () => {
  let lineB = { item: 'b', quantity: 5, uom: 'NOS', quotes: [{ vendor: 'V', rate: 100 }] };
  lineB = withQuote(lineB, 'V', 'rate', '200');
  lineB = withQuote(lineB, 'V', 'rate', '0');
  assert.equal(isZeroRate(lineB.quotes[0]), true);
  const c = {
    vendors: [{ key: 'V', supplier: 's' }],
    lines: [{ item: 'a', quantity: 2, uom: 'NOS', quotes: [{ vendor: 'V', rate: 50 }] }, lineB],
  };
  const totals = computeTotals(c);
  assert.equal(totals.vendors.V.basic, 100);
  assert.equal(totals.vendors.V.quotedLines, 1);
  assert.equal(totals.vendors.V.zeroRateLines, 1);
  assert.equal(totals.vendors.V.complete, true);
  assert.deepEqual(awardProblems(c, 'V'), []);
});
