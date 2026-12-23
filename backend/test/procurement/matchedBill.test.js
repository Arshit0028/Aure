import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import '../../src/tenancy/plantScope.js';
import '../../src/models/index.js';
import '../../src/models/procurementControl.js';
import {fromMatch,checkLines,verifyAllocation} from '../../src/services/procurement/billSource.js';
import {billFromReceipts,billableOrders,claimBilledQty,overrideMatch,cancelBill} from '../../src/services/procurementDesk.js';
import {handoffBill,accountsInbox} from '../../src/services/procurement/accountsHandoff.js';
import {withTransaction} from '../../src/config/db.js';

const id=()=>new mongoose.Types.ObjectId();
const purchaseOrder=id(),supplier=id(),plant=id(),item=id(),grn=id(),grnLine=id(),purchaseOrderLine=id();
const match={_id:id(),active:true,number:'IM-CI-'+id(),plant,supplier,purchaseOrder,invoiceNo:'12289',invoiceKey:'12289',
  invoiceDate:new Date(),invoiceTotal:802.23,computedTotal:712.4,roundOff:0,otherCharges:500,status:'APPROVED',financialYear:'2026-27',
  lines:[{purchaseOrderLine,item,qty:2,rate:90,taxRate:18,allocations:[{grn,grnLine,qty:2}]}]};
test('a hold, duplicate, incomplete allocation or GST mismatch cannot become an approved bill',()=>{
  for(const changes of [{status:'ON_HOLD'},{active:false},{vendorBill:id()},{lines:[{...match.lines[0],qty:3}]}])
    assert.throws(()=>fromMatch({...match,...changes}));
  const [l]=fromMatch(match).lines;
  assert.throws(()=>checkLines([l,l]));
  assert.throws(()=>verifyAllocation(l,{item,purchaseOrderLine},{item,_id:purchaseOrderLine,taxRate:12}));
});

const uri='mongodb://127.0.0.1:27017/aure_ci_integration?replicaSet=rs0&directConnection=true';
test('completed PO remains billable until posting, matched rate is net and Accounts reviews the difference',{skip:process.env.MONGO_URI!==uri},async t=>{
  await mongoose.connect(uri);
  t.after(()=>mongoose.disconnect());
  const {PurchaseOrder,Grn,SupplierInvoiceMatch,VendorBill}=mongoose.models;
  const number='PO-CI-'+purchaseOrder;
  await PurchaseOrder.collection.insertOne({_id:purchaseOrder,number,plant,supplier,status:'COMPLETED',receiptStatus:'RECEIVED',
    billingStatus:'BILLED',supplyType:'INTRA',lines:[{_id:purchaseOrderLine,item,receivedQty:2,quantity:2,rate:100,discountPct:10,taxRate:18}]});
  await Grn.collection.insertOne({_id:grn,number:'CI-'+grn,purchaseOrder,supplier,plant,status:'POSTED',
    lines:[{_id:grnLine,purchaseOrderLine,item,acceptedQty:2,receivedQty:2,billedQty:0}]});
  await SupplierInvoiceMatch.collection.insertOne(match);
  const actor={_id:id(),name:'Buyer'}, input={actor,matchId:match._id};
  assert.equal((await billableOrders(number)).length,1);
  const b=await billFromReceipts(input);
  assert.equal(b.subTotal,180);
  assert.equal(b.taxTotal,32.4);
  assert.equal(b.grandTotal,712.4);
  assert.equal(Math.round((b.invoiceTotal-b.grandTotal)*100),8983);
  assert.deepEqual(b.match.issues.map(i=>i.code),['TOTAL']);
  await assert.rejects(billFromReceipts(input),/already linked/);
  await handoffBill(b._id,actor);
  assert.ok((await accountsInbox()).some(row=>row._id.equals(b._id)));
  await assert.rejects(handoffBill(b._id,actor),/Already sent/);
  await cancelBill({billId:b._id,actor,reason:'Correct entry'});
  const d=await billFromReceipts(input);
  await assert.rejects(withTransaction(s=>claimBilledQty(d,s,actor)),/match failed/);
  const checker={_id:id(),name:'Checker'};
  await overrideMatch({billId:d._id,reason:'Confirmed against corrected invoice',accept:'COMPUTED',actor:checker});
  await withTransaction(async session=>{
    await claimBilledQty(d,session,checker);
    await VendorBill.updateOne({_id:d._id},{$set:{status:'POSTED'}},{session});
  });
  assert.equal((await SupplierInvoiceMatch.findById(match._id)).status,'BOOKED');
  assert.equal((await Grn.findById(grn)).lines[0].billedQty,2);
  assert.equal((await billableOrders(number)).length,0);
});
