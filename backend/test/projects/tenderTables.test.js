import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTender,roundedRateCandidate } from '../../src/modules/projects/tenderTables.js';
import { normalizeRows,extendedPaise } from '../../src/modules/projects/policy.js';
test('whole workbook detects independent headers and exact takeoff parent across sheets',()=>{
 const d=prepareTender([{name:'Tender documents',rows:[['Client: Example Ltd'],['Tender No. ABC-123'],['Schedule - Erection'],['Ref','Activity / Supply','Measure','Count','Price','Total','Kind'],['A1','Install fixture','NOS',2,125,250,'WORK'],['Subtotal','','','','',250],['GST @ 18%','','','','',45]]},{name:'Takeoff',rows:[['Material list'],['Parent','Description','Unit','Quantity','Point'],['A1','Fixing','NOS',4,'M1']]}]);
 assert.equal(d.rows.length,2);assert.equal(d.rows[0].point,'A1');assert.equal(d.coverage.length,2);assert.equal(d.rows[1].parent,'A1');assert.equal(d.rows[1].kind,'MATERIAL');assert.equal(d.declaredTotal,'250');assert.equal(d.declaredTax,'45.00');assert.equal(d.rows[0].gst,'18');assert.equal(d.metadata.tenderNo,'ABC-123');assert.equal(d.metadata.clientName,'Example Ltd');
});
test('continuation pages with OCR header noise and wrapped section do not require one page at a time',()=>{
 const hdr=['S. No.','Sub Head / Item of work','Unit','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'];
 const d=prepareTender([{name:'PDF page 1 (OCR)',ocr:true,rows:[hdr,['1','Earth work','sqm','1000.00','70.73','70733.95'],['2','Shuttering','','','0.00','0.00'],['2(a)','Steel plates','sqm','5','20','100']]},{name:'PDF page 2 (OCR)',ocr:true,rows:[['S. No.','Sub Héad / Item of work','. Unit nl','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'],['3','Excavation','cum','2','50','100'],['','','Sub Total','','','70933.95'],['','','GST @ 18%','','','12768.111'],['Gi','sand Total (§','chedule-Civil)','','','83702.06']]}]);
 assert.equal(d.rows.length,3);assert.equal(d.coverage[1].tableDetected,true);assert.equal(d.rows[0].roundedRate,'70.73395');assert.match(d.rows[1].description,/Shuttering/);assert.equal(d.declaredTotal,'70933.95');assert.equal(d.declaredTax,'12768.11');
});
test('rounded rates require explicit reconciliation and preserve the displayed source rate',()=>{
 const row={point:'1',description:'Earth work',uom:'SQM',quantity:'1000',rate:'70.73',amount:'70733.95'};
 assert.throws(()=>normalizeRows([row]),/differs/);
 const [v]=normalizeRows([{...row,rateBasis:'PRINTED_AMOUNT'}]);assert.equal(v.amount,7073395);assert.equal(v.printedRate,70.73);assert.equal(v.rate,70.73395);assert.equal(extendedPaise(v.quantity,v.rate),v.amount);
 assert.throws(()=>normalizeRows([{...row,quantity:'4000',rateBasis:'PRINTED_AMOUNT'}]),/does not reconcile/);
 assert.equal(roundedRateCandidate('4000','70.73','70733.95'),null);
});
test('formula evidence and unresolved or duplicate rows remain visible; unrelated source is not fabricated',()=>{
 const d=prepareTender([{name:'BOQ',rows:[['Description','Unit','Qty','Rate','Amount','Point'],['Work','NOS',{formula:true,value:2},125,250,'A'],['Missing unit','','1','10','10','B'],['Work','NOS',2,125,250,'A']]},{name:'Notes',rows:[['General conditions']]}]);
 assert.equal(d.rows.length,3);assert.equal(d.rows[0].needsFormulaReview,true);assert.ok(d.rows[1].issues.some(x=>x.includes('Missing')));assert.ok(d.rows[2].issues.some(x=>x.includes('Duplicate')));assert.equal(d.coverage[1].tableDetected,false);
});


test('ruled scanned continuation with a missing header is recovered from adjacent recognized geometry',()=>{
 const hdr=['S. No.','Sub Head / Item of work','Unit','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'];
 const mk=(page,rows)=>({name:'PDF page '+page+' (OCR)',page,grid:true,ocr:true,rows});
 const draft=prepareTender([mk(1,[hdr,['1','Work one','NOS','2','100','200']]),mk(2,[['','Unreadable heading','','','',''],['2','Work two','NOS','3','100','300'],['3','Work three','NOS','4','100','400']]),mk(3,[hdr,['4','Work four','NOS','1','100','100'],['','Subtotal','','','','1000']])]);
 assert.equal(draft.rows.length,4);assert.equal(draft.coverage[1].inherited,true);assert.equal(draft.declaredTotal,'1000');assert.equal(draft.rows[1].point,'2');
});
test('numbered printed caption row repairs missing point and unit header without a tender-specific template',()=>{
 const sheet={name:'PDF page 1 (OCR)',page:1,grid:true,ocr:true,rows:[['5','Sub Head / Item of work','Un.t','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'],['1','2','3','4','5','6 (3x5)'],['1','Earth work','SQM','10','20','200']]};
 const draft=prepareTender([sheet]);assert.equal(draft.rows.length,1);assert.equal(draft.rows[0].point,'1');assert.equal(draft.rows[0].uom,'SQM');assert.equal(draft.coverage[0].tableDetected,true);
});
test('no inheritance for differently structured or ordinary note sheets',()=>{
 const hdr=['Point','Description','Unit','Qty','Rate','Amount'];const draft=prepareTender([{name:'PDF page 1',page:1,grid:true,rows:[hdr,['1','Work','NOS',2,100,200]]},{name:'PDF page 2',page:2,grid:true,rows:[['1','unrelated note','','','',''],['2','another note','','','','']]},{name:'Notes',rows:[['1','note','NOS',2,100,200]]}]);
 assert.equal(draft.rows.length,1);assert.equal(draft.coverage[1].tableDetected,false);assert.equal(draft.coverage[2].tableDetected,false);
});

test('no title rows become work when printed numbered caption resolves a damaged first page',()=>{
 const d=prepareTender([{name:'PDF page 1 (OCR)',page:1,grid:true,ocr:true,rows:[['Contract title','Project heading','Text','Other','Unpriced','Cover'],['S. No.','Sub Head / {tem of work','Unit','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'],['4','2','3','4','5','6 (3x5)'],['1','Item one','NOS','2','100','200']]},{name:'PDF page 2 (OCR)',page:2,grid:true,ocr:true,rows:[['S. No.','Sub Head / Item of work','Unit','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'],['2','Section with no measure','','','0.00','7 0.00 ©'],['?','Child activity','NOS','1','100','100'],['3','Second activity','NOS','1','100','100']]}]);
 assert.equal(d.rows.length,3);assert.equal(d.rows[0].point,'1');assert.equal(d.coverage[1].uncertainSections,1);assert.equal(d.coverage[1].sectionEvidence[0].point,'2');
});


test('first scanned page inherited geometry excludes merged tender title and captions, preserves  actual priced data',()=>{
 const hdr=['Point','Description','Unit','Qty','Rate','Amount'];
 const first={name:'PDF page 1 (OCR)',page:1,grid:true,ocr:true,topMatter:'EXAMPLE ELECTRICITY BOARD LIMITED\nName of Work:- Design, engineering and testing for Construction of a transmission station by connecting an existing line\nat Sample Town, District Sample (Example State) against tender specification No. XR-123/2027.\nSCHEDULE- CIVIL WORKS (CIVIL:\nSCHEDULE OF QUANTITIES & PRICES',rows:[
 ['NamWorLILC','2 of Work:- Design, Engineering, Manufacturing','storage at site','station, 2x20 MVA','5','XR-123/2027'],
 ['_','SCHEDULE- CIVIL WORF','S (CIVIL','','',''],
 ['','SCHEDULE OF QUANTITIE:','3&PRIC','=S','',''],
 ['1','Excavation','SQM','1000.00','70.73','70733.95'],
 ['2','Concrete','CUM','5','50','250'],
 ['?','Potential damaged item','???','unreadable','?','?'],
 ]};
 const second={name:'PDF page 2 (OCR)',page:2,grid:true,ocr:true,rows:[hdr,['3','Painting','SQM',2,100,200],['','Subtotal','','','','71183.95']]};
 const d=prepareTender([first,second]);
 assert.deepEqual(d.rows.map(r=>r.point),['1','2','3']);
 assert.equal(d.metadata.name,'Construction of a transmission station');
 assert.equal(d.metadata.tenderNo,'XR-123/2027');
 assert.equal(d.metadata.clientName,'EXAMPLE ELECTRICITY BOARD LIMITED');
 assert.equal(d.metadata.schedule,'CIVIL WORKS');
 assert.equal(d.metadata.site,'Sample Town, District Sample (Example State)');
 assert.equal(d.declaredTotal,'71183.95');
 assert.equal(d.coverage[0].uncertainSections,1);
 assert.match(d.coverage[0].sectionEvidence[0].description,/Potential damaged item/);
 assert.ok(d.rows[0].roundedRate);
});

test('explicit header metadata and independently ordered supply table need no fixed layout',()=>{
 const d=prepareTender([{name:'Various',rows:[['Project name: Replacement equipment'],['Employer: Example Customer'],['Bid No. B-2027'],['Award date: 20/02/2027'],['Contractual completion date: 2027-07-01'],['Schedule - Supply of equipment'],['Total Amount','Quantity','Item Description','UOM','Unit Rate','Item No.'],[250,2,'Electrical component','NOS',125,'A1']]}]);
 assert.equal(d.metadata.name,'Replacement equipment');assert.equal(d.metadata.tenderNo,'B-2027');assert.equal(d.metadata.awardDate,'2027-02-20');assert.equal(d.metadata.completionDate,'2027-07-01');assert.equal(d.rows.length,1);assert.equal(d.rows[0].kind,'PRODUCT');
});

test('plausible incomplete measured work is retained even when called a schedule',()=>{
 const hdr=['Point','Description','Unit','Qty','Rate','Amount'];
 const d=prepareTender([{name:'PDF page 1 (OCR)',page:1,grid:true,ocr:true,rows:[hdr,['1','Schedule of quantities to be surveyed','NOS','2','',''],['2','Second measurement','NOS','3','10','30']]}]);
 assert.equal(d.rows.length,2);assert.equal(d.rows[0].point,'1');assert.ok(d.rows[0].issues.some(x=>x.includes('Missing')));
});

import {textBand} from '../../ocr/grid.mjs';
test('independent crop ignores specks and preserves multiline evidence',()=>{
 const pixels=new Uint8Array(100*50*4).fill(255);
 const cell={width:100,height:50,getContext:()=>({getImageData:()=>({data:pixels})})};
 pixels.fill(0,0,8);
 pixels.fill(0,20*400,30*400);
 assert.deepEqual(textBand(cell),[16,18]);
 pixels.fill(0,37*400,46*400);
 assert.deepEqual(textBand(cell),[0,50]);
});
test('a decimal half tie reconciles only after explicit review',()=>{
 const row={point:'52(b)',description:'PVC pipe',uom:'MTR',quantity:'50',rate:'301.96',amount:'15097.75'};
 assert.equal(roundedRateCandidate(row.quantity,row.rate,row.amount),301.955);
 assert.equal(roundedRateCandidate('50','301.95','15097.75'),null);
 assert.throws(()=>normalizeRows([row]),/differs/);
 assert.equal(normalizeRows([{...row,rateBasis:'PRINTED_AMOUNT'}])[0].amount,1509775);
});
test('OCR fragments need independent price evidence and remain traceable',()=>{
 const d=prepareTender([{name:'PDF page 1 (OCR)',ocr:true,page:1,rows:[
  ['Point','Description','Unit','Qty','Rate','Amount'],
  ['7','Concrete','CUM','590','5470.68','or 3227701.33'],
  ['12','Brick masonry','SQM','713','926.50','TT 660595.91'],
  ['13','Other','SQM','713','926.50','TT 660000.00'],
  ['14','Work','SQM','563900','490.19','2858278.95']
 ]}]);
 assert.deepEqual(d.rows.map(r=>r.amount),['3227701.33','660595.91','TT 660000.00','2858278.95']);
 assert.match(d.rows[0].issues.join(' '),/or 3227701.33/);
 assert.equal(d.rows[3].quantity,'563900');
 assert.equal(d.rows[3].roundedRate,undefined);
});

test('damaged duplicate references keep both rows and offer the independent reading',()=>{
 const d=prepareTender([{name:'Scan',ocr:true,page:1,grid:true,
  rows:[['Point','Description','Unit','Qty','Rate','Amount'],['1','Earthwork','CUM','2','20','40'],['1','Brickwork','CUM','2','45','9000']],
  alternatives:[[],[],['11']]}]);
 assert.equal(d.rows.length,2);
 assert.equal(d.rows[1].point,'1');
 assert.equal(d.rows[1].otherPoint,'11');
 assert.equal(d.rows[1].amount,'9000');
 assert.equal(d.rows[1].scanSuggestion.value,'90.00');
 assert.throws(()=>normalizeRows(d.rows),/duplicate point/i);
});

test('tax with damaged caption requires matching subtotal and percentage',()=>{
 const scan=value=>prepareTender([{name:'Scan',ocr:true,page:1,grid:true,rows:[
  ['Point','Description','Unit','Qty','Rate','Amount'],['1','Site work','JOB','1','200','200'],
  ['','Sub Total','','','','200'],['','B :','','18','',value]]}]);
 assert.equal(scan('36').rows.length,1);
 assert.equal(scan('36').declaredTax,'36.00');
 assert.equal(scan('37').rows.length,2);
});

test('only independently reconciling OCR fragments yield suggestions',()=>{
 const rows=[['Point','Description','Unit','Qty','Rate','Amount'],['2','Floor','SQM','100','3 603.17','360317.00'],['3','Floor','SQM','100','3 603.17','69317.31']];
 const d=prepareTender([{name:'Scan',ocr:true,page:1,grid:true,rows}]);
 assert.equal(d.rows[0].scanSuggestion.value,'3603.17');
 assert.equal(d.rows[1].scanSuggestion,undefined);
 assert.equal(prepareTender([{name:'Sheet',rows}]).rows[0].scanSuggestion,undefined);
});

test('consecutive OCR children with a lost leading digit require review under the printed heading',()=>{
  const hdr=['S. No.','Sub Head / Item of work','Unit','Qty','Unit Rates (Rs.)','Total Amount (Rs.)'];
  const d=prepareTender([{name:'PDF page 6 (OCR)',ocr:true,rows:[
    hdr,['47','Pipe work','','','0.00','0.00'],['7(a)','Large pipe','m','2','40','80'],['7(b)','Small pipe','m','1','20','20'],
    ['48','Concrete','cum','2','50','100'],['','','Sub Total','','','200']
  ]}]);
  assert.deepEqual(d.rows.map(r=>r.point),['7(a)','7(b)','48']);
  for(const r of d.rows.slice(0,2)){
    assert.equal(r.referenceCheck,true);
    assert.match(r.referenceHint,/heading 47/);
  }
  assert.equal(d.rows[2].referenceCheck,undefined);
  assert.equal(d.declaredTotal,'200');
});
