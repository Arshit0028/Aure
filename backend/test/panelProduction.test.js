import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import sift from 'sift';
import XLSX from 'xlsx';
import { productionFloor } from '../src/modules/orderFlow/routes.js';
import { OrderLifecycle, O2cPolicy } from '../src/models/orderLifecycle.js';
import { extractFreeFormatRowsFromWorkbook, matchAgainstPlantItems, deduplicateMatchedLines } from '../src/services/aiWorkOrderBom.js';
import { compatible, panelWarning } from '../src/services/panelChecks.js';
import { insertMaterial, materialId, materialIndex } from '../src/services/plantMaterial.js';

test('HT floor includes confirmed pending Design jobs as view-only, preserving assigned floors', async t => {
  const { WorkOrder, Item, SalesOrder } = mongoose.models;
  const id = () => new mongoose.Types.ObjectId();
  const item = { _id: id(), name: '33kV MV Panel', category: 'MV (HT) Panel', sku: 'MVP-33KV' };
  const order = { _id: id(), confirmedAt: new Date(), status: 'CONFIRMED', lines: Array.from({length:6}, (_,i) => ({
    _id:id(), panel:{title:(i<4?'33':'11')+' kV VCB'}
  })) };
  const customer = String(id());
  const rows = order.lines.map((line,i) => ({ _id:id(), customer, salesOrder:order._id, salesOrderLine:line._id,
    salesOrderNumber:'SO/2026/00010', quantity:i?1:2, item:item._id, status:'DRAFT', productionStage:'ORDER_RECEIVED' }));
  const query = data => ({ select(){return this}, populate(){return this}, setOptions(){return this},
    sort(){return this}, skip(){return this}, limit(){return this}, lean: async()=>data });
  t.mock.method(WorkOrder.collection,'distinct', async()=>[item._id]);
  t.mock.method(Item.collection,'find',()=>({toArray:async()=>[item]}));
  t.mock.method(O2cPolicy,'findOne',()=>query({managementApprovalBeforeRelease:true}));
  t.mock.method(OrderLifecycle,'find',()=>query([{salesOrder:order._id}]));
  t.mock.method(SalesOrder,'find',f=>query([order].filter(sift(f))));
  t.mock.method(WorkOrder,'countDocuments',async f=>rows.filter(sift(f)).length);
  t.mock.method(WorkOrder,'find',f=>query(rows.filter(sift(f)).map(r=>({...r,item}))));
  const handler = productionFloor.stack.find(l=>l.route?.path==='/work-orders').route.stack.at(-1).handle;
  const get = async (includeDesign, floor='HT_PANEL', filters={}) => {
    let result;
    await handler({user:{shopfloors:['HT_PANEL']},query:{floor,includeDesign,...filters,search:'SO/2026/0010'}},
      {json:r=>{result=r}},e=>{throw e});
    return result;
  };
  assert.equal((await get('0')).data.length,0);
  const {data,meta}=await get('1');
  assert.equal(meta.total,6);
  assert.equal(data.reduce((n,w)=>n+w.quantity,0),7);
  assert.equal(data.filter(w=>w.productWarning).length,2);
  assert.ok(data.every(w=>w.withDesign && !w.planningAvailable && w.shopfloor==='HT_PANEL'));
  await assert.rejects(get('1','LT_PANEL'),e=>e.status===403);
  const selected = await get('1', 'HT_PANEL', { customer, product: String(item._id) });
  assert.equal(selected.meta.total, 6);
  assert.equal((await get('1', 'HT_PANEL', { customer: String(id()) })).meta.total, 0);
  assert.equal((await get('1', 'HT_PANEL', { customer, product: String(id()) })).data.length, 0);
  order.confirmedAt=null;
  assert.equal((await get('1')).data.length,0);
});

test('worksheet selection preserves source, excludes feeder headers and sums once',async()=>{
  const book=XLSX.utils.book_new();
  for(const name of ['Panel A','Panel B']) XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([
    ['BOQ : '+name],['Sr. No.','Item Description','Make','CAT NO','QTY','UNIT'],
    ['A','Feeder','','',2,'SET'],[1,'2A FP MCB','ABB','X',4,'NOS']
  ]),name);
  const input=XLSX.write(book,{type:'buffer',bookType:'xlsx'});
  const read=sheets=>extractFreeFormatRowsFromWorkbook(input,'test.xlsx',{useAi:false,sheets});
  const both=await read();
  assert.equal(both.rows.length,2);
  const [line]=deduplicateMatchedLines(both.rows).lines;
  assert.equal(line.quantity,8);
  assert.deepEqual(line.sourceRows,['Panel A!4','Panel B!4']);
  assert.equal((await read(['Panel B','Panel B'])).rows.length,1);
  await assert.rejects(read(['unknown']));
});

test('even high-confidence AI cannot override rating, family or stock unit',async()=>{
  const item={_id:'1',sku:'MCB-X',name:'32A FP MCB',uom:{code:'NOS'}};
  const row={rawName:'2A FP MCB',rawUom:'NOS',quantity:1};
  const [pick]=await matchAgainstPlantItems([row],{items:[item],useAi:true,groqFn:async()=>({data:{matches:[{rowIndex:0,matchedItemId:'1',confidence:1}]}})});
  assert.equal(pick.item,null);
  assert.deepEqual(pick.candidates,[]);
  assert.ok(!compatible({rawName:'16A socket'}, {name:'16A capacitor contactor'}));
  assert.ok(!compatible(row,{name:row.rawName}), 'missing stock unit requires review');
  assert.ok(!compatible({...row,rawUom:'SET'},{...item,name:row.rawName}));
  assert.ok(panelWarning({description:'11 kV VCB'},{name:'33kV MV Panel'}));
});

test('both import paths contend on one plant identity and reject ambiguous master rows',async()=>{
  const names=new Set();
  const Item={create:async d=>{
    if(names.has(String(d._id))) throw Object.assign(new Error(),{code:11000});
    names.add(String(d._id)); return d;
  }};
  const [a,b]=await Promise.allSettled(['2A FP MCB','2a  fp mcb'].map(name=>insertMaterial(Item,null,{name})));
  assert.equal(a.status,'fulfilled'); assert.equal(b.reason.status,409);
  assert.notEqual(String(materialId(null,'MCB')),String(materialId('national','MCB')));
  assert.throws(()=>materialIndex([{name:'MCB'},{name:'mcb'}]).find({rawName:'MCB'}));
});

test('upload to draft BOM, enforce permissions, retry without another stock item', async t => {
  const { WorkOrder, Item, Bom, Uom, AuditEvent } = mongoose.models;
  const { attachAiWoBom } = await import('../src/services/aiWorkOrderBom.js');
  const id = () => new mongoose.Types.ObjectId();
  const uom = {_id:id(),code:'NOS'};
  const wo = {_id:id(),number:'WO/DUMMY',quantity:2,item:{_id:id(),sku:'HT',uom:uom._id},
    productionStage:'ORDER_RECEIVED',status:'DRAFT',components:[],save:async()=>{}};
  const items=[];
  const query = data=>({select(){return this},session(){return this},populate(){return this},sort(){return this},lean:async()=>data,then:resolve=>resolve(data)});
  t.mock.method(WorkOrder,'findById',()=>query(wo));
  t.mock.method(Item,'find',()=>query(items));
  t.mock.method(Item,'exists',async()=>false);
  t.mock.method(Item,'create',async d=>{items.push({...d,uom});return {...d,toObject:()=>d}});
  t.mock.method(Uom,'find',()=>query([uom]));
  t.mock.method(AuditEvent,'create',async docs=>docs);
  t.mock.method(Bom,'find',()=>query([]));
  t.mock.method(Bom,'findOne',()=>query({version:1,number:'BOM-TEST'}));
  t.mock.method(Bom,'create',async d=>({_id:id(),...d}));
  t.mock.method(Bom.collection,'updateOne',async()=>({}));
  const book=XLSX.utils.book_new();
  for(const name of ['Panel A','Panel B']) XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([
    ['BOQ : '+name],['Sr. No.','Item Description','Make','CAT NO','QTY','UNIT'],
    [1,'2A FP MCB','ABB','X',4,'NOS']
  ]),name);
  const {rows}=await extractFreeFormatRowsFromWorkbook(XLSX.write(book,{type:'buffer',bookType:'xlsx'}),'demo.xlsx',{useAi:false});
  const {lines}=deduplicateMatchedLines(await matchAgainstPlantItems(rows,{items,useAi:false}));
  const payload={woId:wo._id,components:lines,actor:{_id:id(),permissionSet:new Set()}};
  await assert.rejects(attachAiWoBom(payload), /Resolve every/);
  payload.autoCreateMissing=true;
  await assert.rejects(attachAiWoBom(payload), /permission/);
  payload.actor.permissionSet.add('inventory.create');
  for(const count of [1,0]) {
    const out=await attachAiWoBom(payload);
    assert.equal(out.createdItems.length,count);
    assert.equal(items.length,1);
    assert.equal(wo.components[0].requiredQty,8);
    assert.equal(out.bom.status,'DRAFT');
    assert.equal(out.workOrder.bomApproved,false);
  }
});
