import mongoose from 'mongoose';
import {receiptOrigin} from './supplierCostPolicy.js';
const S=v=>String(v?._id||v||'');
const key=x=>[S(x.item),S(x.warehouse),x.batchNo||''].join('|');
export async function receiptProvenance(entries){
 if(!entries.length)return new Map();
 const ids=[...new Set(entries.map(e=>S(e.item)))],warehouses=[...new Set(entries.map(e=>S(e.warehouse)))];
 const named=[...new Set(entries.map(e=>e.batchNo).filter(Boolean))];
 const filter={item:{$in:ids},warehouse:{$in:warehouses},direction:'IN',$or:[{batchNo:{$in:named}},{batchNo:{$exists:false}},{batchNo:''},{batchNo:null}]};
 const inbound=await mongoose.models.StockLedgerEntry.find(filter).select('item warehouse batchNo referenceType referenceId movementType postedAt').lean();
 const grns=await mongoose.models.Grn.find({_id:{$in:[...new Set(inbound.filter(e=>e.referenceType==='Grn').map(e=>S(e.referenceId)).filter(x=>mongoose.isValidObjectId(x)))]},status:'POSTED'}).select('number supplier').populate('supplier','code name').lean();
 const byId=new Map(grns.map(g=>[S(g._id),g])),byKey=new Map();
 for(const e of inbound){const k=key(e);if(!byKey.has(k))byKey.set(k,[]);byKey.get(k).push(e);}
 return new Map(entries.map(e=>[S(e._id),e.batchNo?receiptOrigin(byKey.get(key(e))||[],byId,e.postedAt):{status:'UNVERIFIED'}]));
}
