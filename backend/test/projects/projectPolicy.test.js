import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRows,summary,extendedPaise,paise,masterSku,checkExcess,raValue,canTransition,qtyAdd,allocateTax } from '../../src/modules/projects/policy.js';
const row=(extra={})=>({point:'1',description:'Excavate foundation',kind:'WORK',uom:'CUM',quantity:'4028',rate:'362.7381951341',source:'Annexure IV page 1',...extra});
test('Indian numbers and exact paise, including contract rate with extended precision',()=>{
 const [r]=normalizeRows([row({quantity:'4,028',amount:'14,61,109.45'})]);
 assert.equal(r.amount,146110945); assert.equal(summary([r]),146110945);
 assert.equal(paise('₹4,13,08,547.41'),4130854741);
 assert.equal(extendedPaise(135,1275.760741),17222770);
});
test('printed amount discrepancies and missing quantity fail closed',()=>{
 assert.throws(()=>normalizeRows([row({amount:'1461109.44'})]),/differs/);
 assert.throws(()=>normalizeRows([row({quantity:''})]),/valid number/);
 assert.throws(()=>normalizeRows([row({quantity:'1,2,3'})]),/valid number/);
 assert.throws(()=>normalizeRows([row({rate:'362.7381951341234'})]),/precision/);
});
test('explicit material takeoff is not sales value; no unknown parent',()=>{
 const rows=normalizeRows([row(),row({point:'cement',kind:'MATERIAL',description:'Cement OPC',uom:'KG',quantity:'50',parent:'1',rate:'',amount:''})]);
 assert.equal(rows[1].amount,0);assert.equal(summary(rows),rows[0].amount);
 assert.throws(()=>normalizeRows([row({kind:'MATERIAL',parent:'missing'})]),/unknown|No priced/);
 assert.throws(()=>normalizeRows([row(),row()]),/duplicate/);
});
test('new master identity independent of project, price, order quantity; materials separate',()=>{
 const [a]=normalizeRows([row()]),[b]=normalizeRows([row({point:'9',description:'  EXCAVATE foundation ',quantity:'50',rate:'100'})]),[c]=normalizeRows([row({kind:'MATERIAL'})]);
 assert.equal(masterSku(a),masterSku(b));assert.notEqual(masterSku(a),masterSku(c));assert.match(masterSku(a),/^NILS002-PRJ-/);
});
test('excess approval uses cumulative quantity and same UOM plan',()=>{
 assert.equal(checkExcess({planned:10,used:8,requested:2}).requiresApproval,false);
 assert.deepEqual(checkExcess({planned:10,used:8,requested:4}),{next:12,excess:20,requiresApproval:true});
 assert.equal(checkExcess({planned:10,used:8,requested:4,approvedLimit:12}).requiresApproval,false);
 assert.equal(qtyAdd(0.1,0.2),0.3);
});
test('RA discount remains bill-level and cannot exceed gross',()=>{
 const lines=[{amount:10000},{amount:15000}];assert.deepEqual(raValue(lines,'PERCENT',10),{gross:25000,discount:2500,net:22500});
 assert.deepEqual(raValue(lines,'FLAT','25.01'),{gross:25000,discount:2501,net:22499});
 assert.throws(()=>raValue(lines,'FLAT',251),/exceeds/);
});
test('agreement and completion evidence gate the lifecycle',()=>{
 assert.equal(canTransition('AWARDED','IN_PROGRESS',new Set(['PO'])),false);
 assert.equal(canTransition('AWARDED','IN_PROGRESS',new Set(['PO','AGREEMENT'])),true);
 assert.equal(canTransition('TESTING','COMPLETED',new Set(['TESTING','COMMISSIONING'])),false);
 assert.equal(canTransition('TESTING','COMPLETED',new Set(['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE'])),true);
 assert.equal(canTransition('TENDERING','COMPLETED',new Set()),false);
});

test('contract tax group rounding allocates paise, line rounding remains explicit',()=>{
 const rows=normalizeRows([row({quantity:1,rate:'0.03',gst:'18%'}),row({point:'2',quantity:1,rate:'0.03',gst:18})]);
 assert.equal(allocateTax(rows,'GROUP').total,1);
 assert.equal(rows.reduce((s,r)=>s+r.tax,0),1);
 assert.equal(allocateTax(rows,'LINE').total,2);
 assert.deepEqual(allocateTax(normalizeRows([row()]),'GROUP'),{complete:false,total:null});
});
