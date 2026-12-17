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
