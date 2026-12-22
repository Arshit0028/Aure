import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import { renderCommercialDocument } from '../../src/services/pdf/commercialDocument.js';
import {brandAsset} from '../../src/services/pdf/officialBrand.js';
function fixture(){
 const lh={company:{legalName:'NEMR INDUSTRIES PVT. LTD',address:{line1:'KHASRA NO 168-171, ROPAR ROAD, BIR PALASI, P.O. MANJHOLI',city:'NALAGARH',state:'Himachal Pradesh',pincode:'174101',country:'India'},gstin:'02AAGCN9428C1ZP',signatoryName:'NEMR INDUSTRIES'},settings:{accentColor:'#0E2557',showLogo:true,showPageNumbers:true,footerText:'NEMR INDUSTRIES PVT. LTD GST- 02AAGCN9428C1ZP KHASRA NO 168-171, ROPAR ROAD, BIR PALASI P.O. MANJHOLI'},logo:brandAsset('logo')};
 const clauses=['30 days from the date of accepted receipt.','As per terms mentioned in the Purchase Order.','Materials must be delivered within the specified delivery date.','Materials must meet approved specifications; defective goods may be rejected.','Supplier must provide a valid GST invoice with HSN, GSTIN, and applicable tax details.','E-way bill, LR/GR, and delivery challan must be provided wherever applicable.','Short or excess quantities require approval or rectification.','As per manufacturer warranty or agreed PO terms','Any discrepancy must be reported in writing within 7 days.','Subject to written communication and mutual settlement of applicable obligations.'].map((text,i)=>({heading:['Payment','Payment:','Delivery:','Quality:','GST Invoice:','Transport:','Short Supply:','Warranty:','PO Acceptance:','Cancellation:'][i],text}));
 const spec={title:'PURCHASE ORDER',number:'PO/2026/00001',purchaseLayout:true,meta:[['PO no.','PO/2026/00001'],['PO date','19 Nov 2026'],['Delivery by','21 Nov 2026'],['Payment terms','30 days']],parties:[{heading:'To / Supplier',name:'saini electrical company (0006)',lines:['PLOT NO 40B MAKHAN MAJRA ROAD PINK CITY DARLA CHANDIGARH','C.H, Chandigarh'],gstin:'04EJPPS1717E2Z4',stateCode:'04',contact:'9815108341 | SAINIELECTRIC446@GMAIL.COM'},{heading:'Bill to / Deliver to',name:lh.company.legalName,lines:[lh.company.address.line1,'NALAGARH, Himachal Pradesh, 174101'],gstin:lh.company.gstin,stateCode:'02'}],lines:[{description:'NAME PLATE SIZE 12 X 60 MM ( CRP PANEL ) HOOTER',sku:'RM-PNL-1085',hsn:'8536',qty:2,uom:'NOS*',rate:1200,taxRate:18,taxAmount:432,amount:2832}],unitNote:'* Unit from current Item Master; original order did not record a unit. Verify before external issue.',totals:[['Sub-total',2400],['IGST',432]],grandTotal:2832,currency:'INR',terms:{title:'Purchase terms',clauses},signatory:{designation:'Authorised signatory — Purchase'}};
 return {lh,spec};
}
test('one-line purchase order with ten terms fits one A4 page',async()=>{const {lh,spec}=fixture();const before=JSON.stringify(spec);const buf=await renderCommercialDocument(lh,spec);const pdf=await PDFDocument.load(buf);assert.equal(pdf.getPageCount(),1);assert.equal(buf.pageCount,1);assert.equal(JSON.stringify(spec),before);});
test('long purchase orders continue without forcing one page or mutating data',async()=>{const {lh,spec}=fixture();spec.lines=Array.from({length:75},(_,i)=>({...spec.lines[0],description:'Test material '+(i+1)}));const before=JSON.stringify(spec);const buf=await renderCommercialDocument(lh,spec);const pdf=await PDFDocument.load(buf);assert.ok(pdf.getPageCount()>1);assert.equal(pdf.getPageCount(),buf.pageCount);assert.equal(JSON.stringify(spec),before);});
test('both plants share PO columns but use their own buyer and saved terms', async () => {
  const { purchaseOrderSpec } = await import('../../src/services/pdf/purchaseOrderPdf.js');
  const po = { number:'TEST', date:'2026-03-01', lines:[{quantity:1, rate:10, uom:'NOS', catalogueNo:'000-A'}],
    termsTitle:'Private job name', terms:[{heading:'Payment',body:'Pay after inspection.'}] };
  const specs = ['NEMR001','NILS002'].map(code => {
    const lh = {plant:{code},company:{legalName:code, address:{city:code},gstin:'gst-'+code},settings:{}};
    return purchaseOrderSpec(code==='NEMR001' ? po : {...po, terms:[]}, lh);
  });
  const [a,b]=specs;
  assert.ok(a.purchaseLayout && b.purchaseLayout);
  assert.deepEqual(a.lines,b.lines);
  assert.equal(b.lines[0].catalogueNo,'000-A');
  assert.equal(a.parties[1].gstin,'gst-NEMR001');
  assert.equal(b.parties[1].gstin,'gst-NILS002');
  assert.deepEqual(a.terms,{title:'Terms and Conditions',clauses:[{heading:'Payment',text:'Pay after inspection.'}]});
  assert.equal(b.terms,null);
  assert.doesNotMatch(JSON.stringify(b),/NEMR001|inspection|30 days/);
});

test('PO copies repeat the issued T&C revision and exclude proposed terms', async () => {
  const { purchaseOrderSpec } = await import('../../src/services/pdf/purchaseOrderPdf.js');
  const { termsOnlyPatch } = await import('../../src/services/poTermsRevisionPolicy.js');
  const { lh } = fixture();
  const po = {
    number: 'PO/TEST/19', grandTotal: 2832, revision: 2,
    terms: [{ heading: 'Delivery', body: 'Original clause' }],
    termsRevisionProposal: { proposed: { clauses: [{ body: 'Unissued proposal' }] } },
  };
  const initial = purchaseOrderSpec(po, lh);
  assert.equal(initial.copyLabel, undefined);
  assert.equal(initial.terms.clauses[0].text, 'Original clause');
  const approved = termsOnlyPatch({
    title: 'Order-specific terms', version: 0,
    clauses: Array.from({ length: 22 }, (_, i) => ({ heading: 'Delivery', body: 'Approved clause ' + (i + 1) + '. ' + 'Delivery by agreement. '.repeat(10) })),
  }, { name: 'Reviewer' }, new Date('2026-12-01T10:00:00Z'), 3);
  for (const poType of ['MATERIAL', 'SERVICE']) {
    const spec = purchaseOrderSpec({ ...po, ...approved, poType }, lh);
    assert.equal(spec.copyLabel, 'T&C revision T3');
    assert.equal(spec.terms.title, 'Terms and Conditions — T&C revision T3');
    assert.match(spec.terms.clauses.at(-1).text, /^Approved clause 22/);
    assert.match(spec.meta.find(([key]) => key === 'T&C revision')[1], /T3.*Reviewer/);
    assert.equal(spec.number, po.number);
    assert.equal(spec.grandTotal, po.grandTotal);
    assert.doesNotMatch(JSON.stringify(spec), /Unissued proposal|Original clause/);
    const layout = await renderCommercialDocument(lh, spec);
    assert.ok(layout.pageCount > 1);
  }
});
