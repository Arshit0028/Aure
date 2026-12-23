import mongoose from 'mongoose';
import {envelope, isEmail, sendAndLog} from '../mail/mailCentre.js';
import {recordAudit} from '../audit.js';
import {conflict,notFound} from '../../utils/errors.js';
import {textToHtml} from '../salesEmail.js';

const eligible=['DRAFT','PENDING_APPROVAL','APPROVED'];
const model=()=>mongoose.model('VendorBill');
const mailbox=bill=>String(process.env['ACCOUNTS_EMAIL_'+bill.plant]||'').trim();
export async function handoffInfo(id) {
  const bill=await model().findById(id).select('plant status accountsSentAt accountsMailedAt').lean();
  if(!bill) throw notFound('Bill not found.');
  const address=mailbox(bill);
  return {recipient:isEmail(address)?address:null,sentAt:bill.accountsSentAt,mailedAt:bill.accountsMailedAt};
}

export async function handoffBill(id,actor,email=false) {
  const bill=await model().findById(id).populate('supplier','name').populate('purchaseOrder','number').lean();
  if(!bill) throw notFound('Bill not found.');
  if(!bill.plant || !eligible.includes(bill.status)) throw conflict('Only an open bill with a plant can be sent to Accounts.');
  const address=mailbox(bill);
  if(email && !isEmail(address)) throw conflict('Configure the Accounts mailbox for this plant first.');
  const env=email ? await envelope({actor,to:[address],plant:bill.plant}) : null;
  const now=new Date();
  const gate={_id:bill._id,status:bill.status,...(email?{accountsMailedAt:null,accountsMailPending:null}:{accountsSentAt:null})};
  const set={accountsSentAt:bill.accountsSentAt||now,accountsSentBy:bill.accountsSentBy||actor._id};
  if(email) set.accountsMailPending=now;
  const locked=await model().updateOne(gate,{$set:set});
  if(!locked.modifiedCount) throw conflict('Already sent or the bill changed. Refresh before trying again.');
  await recordAudit({action:'UPDATE',module:'accounts',entityType:'VendorBill',entityId:bill._id,entityNumber:bill.number,actor,message:'Forwarded to Accounts for review'});
  if(email){
    const text=['Vendor bill '+bill.number,'Supplier '+bill.supplier?.name,'PO '+bill.purchaseOrder?.number,
      'Invoice '+bill.supplierBillNo,'Printed total INR '+(bill.invoiceTotal??'not supplied'),
      'Computed bill INR '+bill.grandTotal,'GST INR '+bill.taxTotal,'Match '+bill.match?.status,
      ...(bill.match?.issues||[]).map(i=>i.message),'Review in Purchase → Vendor bills. This email does not approve or post the bill.'].join('\n');
    try {
      await sendAndLog({actor,env,plant:bill.plant,entityType:'VendorBill',entityId:bill._id,entityNumber:bill.number,
        templateCode:'BILL_ACCOUNTS',subject:'Accounts review · '+bill.number,text,html:textToHtml(text)});
    } catch(error){
      await model().updateOne({_id:id,accountsMailPending:now},{$unset:{accountsMailPending:1}});
      throw conflict('Bill forwarded in the ERP. Email failed. Check Mail history before retrying.');
    }
    await model().updateOne({_id:id,accountsMailPending:now},{$set:{accountsMailedAt:new Date()},$unset:{accountsMailPending:1}});
  }
  return handoffInfo(id);
}

export function accountsInbox(){
  return model().find({accountsSentAt:{$ne:null},status:{$in:eligible}})
    .select('number supplierBillNo supplier grandTotal match.status accountsSentAt accountsMailedAt')
    .sort({accountsSentAt:-1}).limit(100).populate('supplier','name').lean();
}
