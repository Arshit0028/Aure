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

import {textBand,textColumns} from '../../ocr/grid.mjs';
import {allocateTax,summary,MAX_POINTS} from '../../src/modules/projects/policy.js';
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

test('textColumns aligns borderless digital PDF tables by X coordinates and keeps full-width footers single-cell',()=>{
  const tok=(x,y,w,str)=>({str,width:w,transform:[1,0,0,10,x,y]});
  const items=[
    tok(30,760,180,'EXAMPLE POWER COMPANY LIMITED'),
    tok(30,720,30,'Sl.No.'),tok(75,720,45,'HSN Code.'),tok(135,720,55,'Description'),tok(340,720,25,'Qty'),tok(390,720,25,'UOM'),tok(445,720,48,'Unit Price'),tok(520,720,42,'Amount'),
    tok(450,708,24,'( Rs.)'),tok(526,708,24,'( Rs.)'),
    tok(35,692,8,'1'),tok(75,692,35,'995414'),tok(135,692,165,'11kV Substation Transformer'),tok(342,692,20,'1.00'),tok(392,692,15,'NO'),tok(445,692,50,'245,000.00'),tok(518,692,50,'245,000.00'),
    tok(35,680,28,'(10.10)'),tok(135,680,145,'complete with all accessories'),
    tok(392,668,30,'IGST@'),tok(455,668,20,'18%'),tok(524,668,44,'44,100.00'),
    tok(30,620,520,'ww________________________________________________________________________________'),
    tok(30,608,420,'Regd. Office: Electric Sub-station, Knowledge Park - IV, Greater Noida'),
  ];
  const grid=textColumns(items);
  assert.ok(Array.isArray(grid));
  assert.deepEqual(grid[1],['Sl.No.','HSN Code.','Description','Qty','UOM','Unit Price','Amount']);
  assert.deepEqual(grid[2],['','','','','','( Rs.)','( Rs.)']);
  assert.deepEqual(grid[3],['1','995414','11kV Substation Transformer','1.00','NO','245,000.00','245,000.00']);
  assert.deepEqual(grid[4],['(10.10)','','complete with all accessories','','','','']);
  assert.deepEqual(grid[5],['','','','','IGST@','18%','44,100.00']);
  assert.deepEqual(grid[6],['ww________________________________________________________________________________']);
  assert.deepEqual(grid[7],['Regd. Office: Electric Sub-station, Knowledge Park - IV, Greater Noida']);
});

test('borderless digital SAP work order merges wrapped sub-codes, reconciles per-line GST and stops at Total Order Value',()=>{
  const hdr=['Sl.No.','HSN Code.','Description','Qty','UOM','Unit Price','Amount'];
  const unitSub=['','','','','','( Rs.)','( Rs.)'];
  const rule=['ww_____________________________________________________________________'];
  const foot=['EXAMPLE UTILITY COMPANY LIMITED','Regd. Office: Sector 10, Greater Noida','Page 1 of 3'];
  const mkPage=(page,body,extraRaw='')=>({
    name:'PDF page '+page,
    page,
    ocr:false,
    grid:false,
    rawText:extraRaw,
    rows:[['EXAMPLE UTILITY COMPANY LIMITED'],['Page '+page+' of 3'],hdr,unitSub,...body,rule,...foot.map(t=>[t.replace('1',String(page))])]
  });
  const p1=mkPage(1,[
    ['1','995414','11kV Substation Transformer','1.00','NO','100.03','100.03'],
    ['(10.10)','','complete with bushings','','','',''],
    ['','','','','IGST@','18%','18.01'],
    ['2','995414','11kV XLPE Cable','1.00','M','100.00','100.00'],
    ['(10.100','','of size 3CX300 sq.mm.','','','',''],
    [')','','armoured copper','','','',''],
  ],'EXAMPLE UTILITY COMPANY LIMITED\nPO No : 4300099999\nDear Sir/Madam,\nSUPPLY ERECTION TESTING AND COMMISSIONING OF BALANCE OF PLANT AT SITE X\nWith reference to your offer');
  const p2=mkPage(2,[
    ['','','and tested at factory','','','',''],
    ['','','','','CGST@','9%','9.00'],
    ['','','','','SGST@','9%','9.00'],
    ['3','995414','Fire Fighting Equipment','1.00','L','100.03','100.03'],
    ['(10.1000','','for control room','','','',''],
    ['0)','','','','','',''],
  ]);
  const p3=mkPage(3,[
    ['','','duly certified by engineers','','','',''],
    ['','','','','IGST@','18%','18.01'],
    ['','','','','','','------------------'],
    ['','','','','','Total Order Value','354.08'],
    ['Terms and conditions follow below'],
    ['100% payment after commissioning','10','NOS','1','10','10','10'],
  ],'NIT No. UTIL/FY26-27/BOP/99 Dated 07th Aug 2026\nSCOPE OF WORK\n-------------\nBalance of Plant at Site X');
  const d=prepareTender([p1,p2,p3]);
  assert.equal(d.rows.length,3);
  assert.deepEqual(d.rows.map(r=>r.point),['1','2','3']);
  assert.equal(d.rows[0].description,'11kV Substation Transformer complete with bushings');
  assert.equal(d.rows[1].description,'11kV XLPE Cable of size 3CX300 sq.mm. armoured copper and tested at factory');
  assert.equal(d.rows[2].description,'Fire Fighting Equipment for control room duly certified by engineers');
  assert.deepEqual(d.rows.map(r=>r.gst),['18','18','18']);
  assert.equal(d.rows[2].uom,'L');
  assert.ok(d.rows.every(r=>r.issues.length===0));
  assert.equal(d.declaredTotal,'300.06');
  assert.equal(d.declaredTax,'54.02');
  assert.equal(d.taxMethod,'LINE');
  assert.equal(d.metadata.poNo,'4300099999');
  assert.equal(d.metadata.tenderNo,'UTIL/FY26-27/BOP/99');
  assert.equal(d.metadata.name,'SUPPLY ERECTION TESTING AND COMMISSIONING OF BALANCE OF PLANT AT SITE X');
  const norm=normalizeRows(d.rows);
  assert.equal(summary(norm),30006);
  assert.equal(allocateTax(norm,d.taxMethod).total,5402);
  assert.equal(allocateTax(norm,'GROUP').total,5401);
});

test('National Projects BOQ accepts up to MAX_POINTS (1000) lines and rejects above limit',()=>{
  assert.equal(MAX_POINTS,1000);
  const hdr=['Point','Description','Unit','Qty','Rate','Amount'];
  const makeRows=n=>Array.from({length:n},(_,i)=>[String(i+1),'Line item '+(i+1),'NOS','1','10','10']);
  const ok600=prepareTender([{name:'BOQ',rows:[hdr,...makeRows(600)]}]);
  assert.equal(ok600.rows.length,600);
  assert.equal(normalizeRows(ok600.rows).length,600);
  assert.throws(()=>prepareTender([{name:'BOQ',rows:[hdr,...makeRows(MAX_POINTS+1)]}]),/More than 1000 possible BOQ\/material lines/);
});

test('clean section headings with blank or placeholder pricing never emit error rows and prefix child items',async()=>{
  const { unit } = await import('../../src/modules/projects/policy.js');
  const hdr=['Sl.No.','Description','Unit','Qty','Rate','Amount'];
  const d=prepareTender([{name:'Civil BOQ',rows:[
    hdr,
    ['A','CIVIL WORKS','','','',''],
    ['1','EARTHWORK','-','-','-','-'],
    ['1.1','Excavation in hard soil','Sq.m.','10','100','1000'],
    ['','STRUCTURAL STEEL WORK','','','',''],
    ['2','Fabrication and erection of steel truss','M.T.','2','50000','100000'],
    ['3','Testing & commissioning complete job (lump sum)','','1','25000','25000'],
  ]}]);
  assert.equal(d.rows.length,3);
  assert.equal(d.coverage[0].uncertainSections,0);
  assert.ok(d.rows.every(r=>r.issues.length===0));
  assert.equal(d.rows[0].point,'1.1');
  assert.match(d.rows[0].description,/EARTHWORK/);
  assert.equal(d.rows[0].uom,'SQM');
  assert.equal(d.rows[1].uom,'MT');
  assert.equal(d.rows[2].uom,'JOB');
  assert.equal(unit('Sq.m.'),'SQM');
  assert.equal(unit('Cu.M'),'CUM');
  assert.equal(unit('Rmt'),'MTR');
  assert.equal(unit('L.S.'),'JOB');
  assert.equal(unit('Nos.'),'NOS');
  assert.equal(unit('Per Sq. Ft.'),'SQFT');
});

