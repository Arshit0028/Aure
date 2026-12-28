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

test('Accounts posts exact instalments in NEMR and NILS with isolated payment histories',
  { skip: process.env.MONGO_URI !== uri }, async t => {
    assert.equal(process.env.NODE_ENV, 'test');
    const { isCloudinaryConfigured } = await import('../../src/config/env.js');
    assert.equal(isCloudinaryConfigured(), false);
    const { default: express } = await import('express');
    const { plantContext } = await import('../../src/tenancy/plantScope.js');
    const { signAccessToken } = await import('../../src/middleware/auth.js');
    const { default: purchase } = await import('../../src/modules/purchase/routes.js');
    await mongoose.connect(uri, { dbName: 'aure_payments_' + id() });
    t.after(() => mongoose.disconnect());
    const app = express();
    const { default: files } = await import('../../src/modules/files/routes.js');
    app.use(express.json(), plantContext);
    app.use('/files', files);
    app.use(purchase);
    app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ message: err.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const { User, UserPlantAccess, Plant, Supplier, Account, VendorBill, SupplierPayment, JournalEntry, FileAsset } = mongoose.models;
    const ap = await Account.create({ code:'2000', type:'LIABILITY', name:'Trade payables', currentBalance:2000.06 });
    const bank = await Account.create({ code:'1010', type:'ASSET', name:'Bank', isBank:true, currentBalance:3000 });
    const plants = [id(), id()];
    for (const [index, code] of ['NEMR','NILS'].entries()) {
      const plant = plants[index], supplier = id(), bill = id(), user = id();
      await Plant.collection.insertOne({ _id:plant, code, name:code, isActive:true });
      await User.collection.insertOne({ _id:user, name:'Accounts '+code, email:code+'@example.test',
        isActive:true, extraPermissions:['accounts.read','accounts.create','accounts.post','purchase.read','files.create'] });
      await UserPlantAccess.collection.insertOne({ user, plants, defaultPlant:plant, allPlants:false });
      await Supplier.collection.insertOne({ _id:supplier, code, name:code, outstanding:1000.03, plant, isActive:true });
      await VendorBill.collection.insertOne({ _id:bill, number:'VB-'+code, supplier, plant, status:'POSTED',
        grandTotal:1000.03, amountPaid:0, outstanding:1000.03, isActive:true });
      const token = signAccessToken({ _id:user });
      const headers = { authorization:'Bearer '+token, 'x-plant':String(plant) };
      const origin = 'http://127.0.0.1:'+server.address().port;
      const form = new FormData();
      form.append('files', new Blob(['%PDF-1.4\nTest receipt '+code+'\n%%EOF'], {type:'application/pdf'}), 'proof.pdf');
      form.append('entityType','VendorBill');
      form.append('entityId',String(bill));
      form.append('category','vendor-bills');
      const upload = await fetch(origin+'/files', {method:'POST',headers,body:form});
      const uploaded = await upload.text();
      assert.equal(upload.status,201,uploaded);
      const proof = await FileAsset.findById(JSON.parse(uploaded).data[0]._id);
      assert.equal(String(proof.entityId),String(bill));
      assert.equal(String(proof.uploadedBy),String(user));
      const send = async (amount, expectedOutstanding, ref, changes = {}, selected = plant) => {
        const response = await fetch('http://127.0.0.1:'+server.address().port+'/payments/record-and-post', {
          method:'POST', headers:{ authorization:'Bearer '+token, 'x-plant':String(selected), 'content-type':'application/json' },
          body:JSON.stringify({ supplier, billId:bill, bankAccount:bank._id, mode:'NEFT', referenceNo:code+ref,
            amount, expectedOutstanding, allocations:[{ bill, amount }], ...changes })
        });
        const body = await response.text();
        assert.ok(response.status < 500, body);
        return { status:response.status, body };
      };
      const check = async (remaining, count) => {
        const b = await VendorBill.findById(bill).lean();
        assert.equal(b.outstanding, remaining);
        assert.equal(b.amountPaid, (100003 - Math.round(remaining*100))/100);
        assert.equal(b.status, remaining ? 'POSTED' : 'CLOSED');
        assert.equal(Boolean(b.paidAt), !remaining);
        assert.equal((await Supplier.findById(supplier)).outstanding, remaining);
        const payments = await SupplierPayment.find({supplier}).lean();
        assert.equal(payments.length, count);
        const history = await fetch(origin+'/bills/'+bill+'/payments',{headers});
        const body = await history.text();
        assert.equal(history.status,200,body);
        const rows = JSON.parse(body).data;
        assert.equal(rows.length,count);
        let total = 0;
        for (const p of payments) {
          assert.equal(p.status,'POSTED');
          assert.equal(rows.find(row=>row._id===String(p._id)).amount,p.amount);
          assert.equal(String(p.plant),String(plant));
          assert.equal(p.allocations[0].amount,p.amount);
          assert.equal(String(p.allocations[0].bill),String(bill));
          const j = await JournalEntry.findById(p.journalEntry).lean();
          assert.equal(String(j.referenceId),String(p._id));
          assert.equal(j.lines.find(l=>l.account.equals(ap._id)).debit,p.amount);
          assert.equal(j.lines.find(l=>l.account.equals(bank._id)).credit,p.amount);
          total += Math.round(p.amount*100);
        }
        assert.equal(total,Math.round(b.amountPaid*100));
      };
      assert.ok((await send(1,1000.03,'wrong',{},plants[1-index])).status >= 400);
      assert.ok((await send(1000.04,1000.03,'over')).status >= 400);
      assert.ok((await send(1,1000.03,'proof',{evidenceIds:[id()]})).status >= 400);
      const first = await send(333.31,1000.03,'A',{evidenceIds:[proof._id]});
      assert.equal(first.status,201,first.body);
      assert.equal(String((await SupplierPayment.findOne({supplier})).attachments[0]),String(proof._id));
      await check(666.72,1);
      assert.equal((await send(1,666.72,'a')).status,409);
      assert.equal((await send(1,1000.03,'stale')).status,409);
      await check(666.72,1);
      // Force a late failure after allocation and journal creation. Both must roll back.
      await Supplier.collection.updateOne({_id:supplier},{$unset:{outstanding:1}});
      assert.equal((await send(10,666.72,'rollback')).status,409);
      await Supplier.collection.updateOne({_id:supplier},{$set:{outstanding:666.72}});
      await check(666.72,1);
      const race = await Promise.all(['B','C'].map(ref=>send(666.71,666.72,ref)));
      assert.equal(race.filter(r=>r.status===201).length,1,JSON.stringify(race));
      assert.ok(race.some(r=>[400,409].includes(r.status)));
      await check(0.01,2);
      const last = await send(0.01,0.01,'final');
      assert.equal(last.status,201,last.body);
      await check(0,3);
      assert.equal((await send(0.01,0,'extra')).status,409);
      await check(0,3);
    }
    assert.equal(await JournalEntry.countDocuments({referenceType:'SupplierPayment'}),6);
    assert.equal((await Account.findById(ap._id)).currentBalance,0);
    assert.equal((await Account.findById(bank._id)).currentBalance,999.94);
  });
