import test from 'node:test';
import assert from 'node:assert/strict';
import {fileProblem,mergeHeader,linePaise} from '../src/pages/projects/annexure.js';

test('project preflight accepts the exact limit and rejects empty, large and unsupported files',()=>{
  for(const ext of ['CSV','xls','xlsx','PDF'])assert.equal(fileProblem({name:'a.'+ext,size:33554432}),'');
  assert.match(fileProblem({name:'a.pdf',size:33554433}),/32 MB/);
  assert.match(fileProblem({name:'a.xls',size:0}),/empty/);
  assert.ok(fileProblem({name:'a.doc',size:12}));
});

test('switching annexures drops stale detected references and keeps operator edits',()=>{
  const old={name:'Project A',clientName:'First',poNo:'PO1'};
  const header={...old,clientName:'Edited',site:'Site'};
  assert.deepEqual(mergeHeader(header,old,{name:'Project B',clientName:'New'}),{name:'Project B',clientName:'Edited',site:'Site',poNo:''});
});

test('paise calculations agree with contract rounding at half a paise',()=>{
  assert.equal(linePaise(1,1.005),101);
  assert.equal(linePaise(1000,70.73395),7073395);
  assert.equal(linePaise(0.1,0.05),1);
  assert.ok(Number.isNaN(linePaise(1,Infinity)));
});

import {progressFigures,tenderProblem} from '../src/pages/projects/annexure.js';
test('multi-file selection checks per-file and aggregate limits',()=>{
 const f={name:'a.pdf',size:32*1024*1024};
 assert.equal(tenderProblem([f,f]),'');
 assert.match(tenderProblem([f,f,{name:'c.pdf',size:1}]),/64 MB/);
 assert.match(tenderProblem(Array(9).fill(f)),/eight/);
});
test('mixed-unit progress, net billing and India-date deadline',()=>{
 const p={points:[{materials:[{planned:2000,issued:1000},{planned:1,issued:3}]}],totalBilled:30,contractValue:200,completionDate:'2026-03-10'};
 assert.deepEqual(progressFigures(p,new Date('2026-03-09T20:00Z')),{materials:'75.0%',billing:'15.0%',completion:'Due today'});
});

import {pendingDocuments} from '../src/pages/projects/annexure.js';
test('execution and completion gates require the latest document revision',()=>{
 const approved=kind=>({kind,status:'APPROVED',revision:1});
 const docs=['PO','AGREEMENT','TESTING','COMMISSIONING'].map(approved);
 assert.deepEqual(pendingDocuments('AWARDED',docs),[]);
 assert.deepEqual(pendingDocuments('TESTING',docs),['COMPLETION_CERTIFICATE']);
 assert.deepEqual(pendingDocuments('AWARDED',[...docs,{kind:'PO',revision:2,status:'DRAFT'}]),['PO']);
});

import {matchesPrintedRate} from '../src/pages/projects/annexure.js';
test('currency rate ties round up at the printed precision',()=>{
  assert.equal(matchesPrintedRate(50,1509775,301.96,2),true);
  assert.equal(matchesPrintedRate(50,1509775,301.95,2),false);
  assert.equal(matchesPrintedRate(50,1509774,301.96,2),false);
});

import { prepareRates, coveragePlan, confirmedCoverage } from '../src/pages/projects/tenderReview.js';
test('rounding candidates retain the printed rate and cannot mask a real discrepancy',()=>{
  const a={quantity:'1000.00', rate:'70.73', amount:'70733.95'};
  const b={...a,amount:'70735.01'};
  const [first,second,material]=prepareRates([a,b,{...a,parent:'1'}]);
  assert.equal(first.rate,'70.73');
  assert.equal(first.rateBasis,'PRINTED_AMOUNT');
  assert.equal(first.roundedRate,'70.73395');
  assert.equal(second.rateBasis,undefined);
  assert.equal(material.rateBasis,undefined);
  assert.equal(a.rateBasis,undefined);
});

test('a reconciled schedule and award reference pages share one explicit final decision',()=>{
  const a={name:'S1 / PDF page 1 (OCR)',sourceId:'S1',role:'SCHEDULE',tableDetected:true,extracted:1,
    uncertainSections:2,sectionEvidence:[{point:'Header'},{point:'4',amount:'0.00'}]};
  const b={name:'S2 / PDF page 1 (OCR)',sourceId:'S2',role:'AWARD',tableDetected:false,extracted:0};
  const inspection={coverage:[a,b],sources:[{id:'S1',role:'SCHEDULE',subtotal:'100.00'},{id:'S2',role:'AWARD',lines:0}]};
  const rows=[{source:a.name+' / table row 5',amount:'100.00'}];
  const plan=coveragePlan(inspection,rows,{},true);
  assert.equal(plan.ready,true);
  assert.deepEqual(confirmedCoverage(plan,false),[]);
  const audit=confirmedCoverage(plan,true);
  assert.deepEqual(audit.map(c=>c.count),[1,0]);
  assert.ok(audit.every(c=>c.reason.length>=5));
  assert.equal(coveragePlan(inspection,rows,{},false).ready,false);
  assert.equal(coveragePlan(inspection,[],{},true).ready,false);
  assert.equal(coveragePlan(inspection,[...rows,{source:'wrong'}],{},true).unlinked,1);
  assert.equal(coveragePlan(inspection,[{...rows[0],amount:'99.99'}],{},true).ready,false);
  assert.equal(coveragePlan(inspection,rows,{[a.name]:'edit'},true).ready,false);
  a.sectionEvidence[1].amount='20.00';
  assert.equal(coveragePlan(inspection,rows,{},true).ready,false);
  assert.equal(coveragePlan(inspection,rows,{[a.name]:'Checked the actual schedule'},true).ready,true);
  b.role='REVIEW';
  assert.equal(coveragePlan(inspection,rows,{[a.name]:'Checked the actual schedule'},true).ready,false);
});

import { matchedScans } from '../src/pages/projects/tenderReview.js';
test('batch review only offers original, uniquely reconciled amount candidates',()=>{
  const source={source:'PDF page 1 / row 1',quantity:'4',rate:'25.00',amount:'99.99',
    scanConflict:true,scanChoices:{amount:['99.99','100.00']},subtotalMatch:true};
  const inspection={rows:[source],declaredTotal:'99.99'};
  assert.equal(matchedScans(inspection,[source]).length,1);
  assert.deepEqual(matchedScans(inspection,[{...source,scanVerified:true}]),[]);
  assert.deepEqual(matchedScans(inspection,[{...source,rate:'24.99'}]),[]);
  assert.deepEqual(matchedScans({...inspection,declaredTotal:'100.01'},[source]),[]);
  assert.deepEqual(matchedScans({...inspection,rows:[{...source,subtotalMatch:false}]},[source]),[]);
});

test('a vision flag always needs a page note and cannot be cleared by amount reconciliation',()=>{
  const page={name:'PDF page 1 (OCR)',tableDetected:true,sourceId:'S1',role:'SCHEDULE',
    extracted:1,visionReview:true,uncertainSections:1,sectionEvidence:[{point:'Header'}]};
  const line={source:page.name+' / row 3',quantity:'1',rate:'100.00',amount:'100.00',
    scanConflict:true,visionNote:'uom • KM',subtotalMatch:true,scanChoices:{amount:['100.00','100.01']}};
  const draft={rows:[line],coverage:[page],sources:[{id:'S1',subtotal:'100.00'}],declaredTotal:'100.00'};
  assert.deepEqual(matchedScans(draft,[line]),[]);
  for (const uncertainSections of [0,1]) {
    page.uncertainSections=uncertainSections;
    const blocked=coveragePlan(draft,[line],{},true);
    assert.equal(blocked.manual.length,1);
    assert.equal(blocked.groups.length,0);
    assert.deepEqual(confirmedCoverage(blocked,true),[]);
    const reason='Compared the unit with the PDF';
    const checked=coveragePlan(draft,[line],{[page.name]:reason},true);
    assert.equal(confirmedCoverage(checked,true)[0].reason,reason);
  }
});

import { awardBasisLabel, boqTotalPaise, unattachedScopePaise, nextPointCode, renumberDuplicatePoints, duplicateRowAt } from '../src/pages/projects/annexure.js';

test('award vs BOQ totals compute unattached annexure scope accurately by GST basis', () => {
  assert.equal(awardBasisLabel('INCL_GST'), 'Incl. GST');
  assert.equal(awardBasisLabel('EXCL_GST'), 'Excl. GST');
  assert.equal(awardBasisLabel('UNSPECIFIED'), '');
  const hpsebl = {
    contractValue: 4130854741,
    contractTax: 743553853,
    taxComplete: true,
    awardValue: 25715862500,
    awardTaxBasis: 'INCL_GST',
  };
  assert.equal(boqTotalPaise(hpsebl), 4874408594);
  assert.equal(unattachedScopePaise(hpsebl), 20841453906);
  // Excl. GST compares against basic BOQ subtotal
  assert.equal(unattachedScopePaise({ ...hpsebl, awardTaxBasis: 'EXCL_GST' }), 25715862500 - 4130854741);
  // No unattached scope when award matches BOQ total
  assert.equal(unattachedScopePaise({ ...hpsebl, awardValue: 4874408594 }), null);
});

test('duplicate point auto-numbering and row duplication keep all lines with collision-free point codes', () => {
  const rows = [
    { point: '1', description: 'Earthwork', uom: 'CUM', quantity: '10', rate: '100', amount: '1000', issues: ['Duplicate point reference.'] },
    { point: '1', description: 'Earthwork', uom: 'CUM', quantity: '20', rate: '125', amount: '2500', issues: ['Duplicate point reference.'] },
    { point: '1-2', description: 'Existing sub', uom: 'CUM', quantity: '5', rate: '90', amount: '450', issues: [] },
    { point: '1', description: 'Earthwork', uom: 'CUM', quantity: '15', rate: '150', amount: '2250', issues: ['Duplicate point reference.'] },
  ];
  const renumbered = renumberDuplicatePoints(rows);
  assert.deepEqual(renumbered.map(r => r.point), ['1', '1-3', '1-2', '1-4']);
  assert.equal(renumbered[1].rate, '125');
  assert.equal(renumbered[3].rate, '150');
  assert.equal(renumbered[1].issues.length, 0);

  const duped = duplicateRowAt(renumbered, 0);
  assert.equal(duped.length, 5);
  assert.equal(duped[1].point, '1-5');
  assert.equal(duped[1].description, 'Earthwork');
  assert.equal(nextPointCode([{ point: 'S1-9' }, { point: 'S1-10' }]), 'S1-11');
});

test('autoResolveDuplicatePoints preserves repeating tender lines with scope suffixes while leaving OCR otherPoint scans for review', async () => {
  const { autoResolveDuplicatePoints, summarizeProjectScopeParts } = await import('../src/pages/projects/annexure.js');
  const rows = [
    { point: '1', description: 'Cable Tray Supply', scopePart: 'SUPPLY', amount: 100000, issues: ['Duplicate point reference.'] },
    { point: '1', description: 'Cable Tray Erection', scopePart: 'ERECTION', amount: 25000, issues: ['Duplicate point reference.'] },
    { point: '11', description: 'OCR damaged line', otherPoint: '17', amount: 5000, issues: ['Duplicate point reference.'] },
    { point: '11', description: 'Legitimate line 11', amount: 6000, issues: ['Duplicate point reference.'] },
  ];
  const { rows: out, fixed } = autoResolveDuplicatePoints(rows);
  assert.equal(fixed, 1);
  assert.equal(out[0].point, '1');
  assert.equal(out[1].point, '1-ERC');
  assert.equal(out[1].issues.length, 0);
  // OCR damaged pair with otherPoint stays untouched so user verifies against PDF
  assert.equal(out[2].point, '11');
  assert.equal(out[3].point, '11');

  // Conditional scope summary: returns null for plain non-EPC projects, and groups EPC parts cleanly when present
  assert.equal(summarizeProjectScopeParts([{ code: '1', amount: 10000 }], []), null);
  const summary = summarizeProjectScopeParts(
    [{ code: '1', scopePart: 'CIVIL', amount: 4874408594 }],
    [
      { label: 'Brought out Items (Annexure-I)', scopePart: 'SUPPLY', annexure: 'Annexure-I', amount: 19515771998 },
      { label: 'Erection/Testing/Commissioning (Annexure-III)', scopePart: 'SITC', annexure: 'Annexure-III', amount: 974828405 },
    ]
  );
  assert.deepEqual(summary.map(s => s.part), ['CIVIL', 'SUPPLY', 'SITC']);
  assert.equal(summary[0].boqBasicPaise, 4874408594);
  assert.equal(summary[1].awardPaise, 19515771998);
});

test('resolvePointAnnexure and buildAnnexureSummary group multi-annexure BOQ points with exact paise subtotals and doc links', async () => {
  const { resolvePointAnnexure, buildAnnexureSummary } = await import('../src/pages/projects/annexure.js');
  const docs = [
    { _id: 'doc-a1', kind: 'ANNEXURE', documentKey: 'S1', name: 'Annexure-I_Supply.pdf' },
    { _id: 'doc-a4', kind: 'ANNEXURE', documentKey: 'ANNEXURE-IV', name: 'Annexure-IV.pdf' },
  ];
  const points = [
    // Legacy project line resolved via S1 prefix in source -> Annexure-I doc
    { _id: 'p1', code: 'S1-1', source: 'S1 / PDF page 1 / row 2', amount: 15000000, tax: 2700000, executed: 2, rate: 50000, materialCost: 4000000, expenses: 500000 },
    // Newly imported project line carrying explicit annexure field -> linked to uploaded Annexure-IV doc
    { _id: 'p2', code: 'S2-1', annexure: 'Annexure-IV', source: 'S2 / PDF page 1 (OCR) / row 1', amount: 20000000, tax: 3600000, executed: 1, rate: 100000, materialCost: 8000000, expenses: 1000000 },
    { _id: 'p3', code: 'S2-2', annexure: 'Annexure-IV', source: 'S2 / PDF page 2 (OCR) / row 4', amount: 5000000, tax: 900000, executed: 0, rate: 50000, materialCost: 0, expenses: 0 },
    // Parented material takeoff row must be ignored in BOQ summary counts
    { _id: 'm1', parent: 'S2-1', code: 'M-1', amount: 100000 },
  ];

  const first = resolvePointAnnexure(points[0], docs);
  assert.equal(first.label, 'Annexure-I');
  assert.equal(first.docId, 'doc-a1');

  const second = resolvePointAnnexure(points[1], docs);
  assert.equal(second.label, 'Annexure-IV');
  assert.equal(second.docId, 'doc-a4');

  const groups = buildAnnexureSummary(points, docs);
  assert.equal(groups.length, 2);
  const a1 = groups.find(g => g.label === 'Annexure-I');
  const a4 = groups.find(g => g.label === 'Annexure-IV');
  assert.equal(a1.count, 1);
  assert.equal(a1.boqBasicPaise, 15000000);
  assert.equal(a1.boqTaxPaise, 2700000);
  assert.equal(a1.executedPaise, 10000000);
  assert.equal(a1.actualCostPaise, 4500000);

  assert.equal(a4.count, 2);
  assert.equal(a4.docId, 'doc-a4');
  assert.equal(a4.boqBasicPaise, 25000000);
  assert.equal(a4.boqTaxPaise, 4500000);
  assert.equal(a4.executedPaise, 10000000);
  assert.equal(a4.actualCostPaise, 9000000);
});

test('1-click review helpers suggest heading prefixes without collisions, reconcile exact paise rates, and auto-propose reconciled terms pages', async () => {
  const {
    suggestedSubItemPoint,
    applySubItemFixes,
    reconcileRowToPrintedAmount,
    reconcileRowToQtyTimesRate,
  } = await import('../src/pages/projects/tenderReview.js');

  assert.equal(suggestedSubItemPoint({ point: '14(c)', referenceHint: 'Scan read 14(c) under heading 44' }), '44(c)');
  assert.equal(suggestedSubItemPoint({ point: 'S1-7(b)', referenceHint: 'Adjacent points are S1-47(a) and S1-47(c)' }), 'S1-47(b)');
  assert.equal(suggestedSubItemPoint({ point: '44(c)', referenceHint: 'Scan read 44(c) under heading 44' }), '');

  const fixed = applySubItemFixes([
    { point: '44(c)', description: 'Existing 44(c)', referenceCheck: false },
    { point: '14(c)', description: 'Duplicate target', referenceCheck: true, referenceHint: 'Scan read 14(c) under heading 44' },
    { point: '17(a)', description: 'Fixable sub-item', referenceCheck: true, referenceHint: 'Scan read 17(a) under heading 47' },
  ], true);
  // Existing 44(c) prevents collision; 14(c) stays 14(c) and is marked verified, while 17(a) cleanly becomes 47(a)
  assert.equal(fixed[1].point, '14(c)');
  assert.equal(fixed[1].pointVerified, true);
  assert.equal(fixed[2].point, '47(a)');
  assert.equal(fixed[2].pointVerified, true);

  const matchedAmt = reconcileRowToPrintedAmount({ quantity: '1000', rate: '70.73', amount: '70733.95' });
  assert.equal(matchedAmt.rate, '70.73395');
  assert.equal(linePaise(Number(matchedAmt.quantity), Number(matchedAmt.rate)), 7073395);

  const matchedQty = reconcileRowToQtyTimesRate({ quantity: '1000', rate: '70.73', amount: '70733.95' });
  assert.equal(matchedQty.amount, '70730.00');

  // Reconciled SCHEDULE terms page with no table auto-proposes confirmation
  const p1 = { name: 'PDF page 1', sourceId: 'S1', role: 'SCHEDULE', tableDetected: true, extracted: 1, uncertainSections: 0 };
  const pTerms = { name: 'PDF page 14', sourceId: 'S1', role: 'SCHEDULE', tableDetected: false, extracted: 0, uncertainSections: 0 };
  const insp = { coverage: [p1, pTerms], sources: [{ id: 'S1', role: 'SCHEDULE', lines: 1, subtotal: '1000.00' }] };
  const rows = [{ source: 'PDF page 1 / row 1', amount: '1000.00' }];
  const plan = coveragePlan(insp, rows, {}, true);
  assert.equal(plan.ready, true);
  assert.equal(plan.manual.length, 0);
  assert.equal(plan.groups.length, 1);
});




