import mongoose from 'mongoose';
import { netRate } from './supplierCostPolicy.js';

/** Supplier + item + stock unit + plant; only earlier approved PO net rates. Never fall back to another supplier. */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Orders that count as a purchase: issued to a supplier at a price someone agreed. */
// Only approved/issued historical orders are comparable.
/** Within this many paise the rate is the same. */
const SAME = 0.005;

/**
 * Pure: how a rate compares with the last price paid.
 *   HIGHER  dearer than last time (red)      LOWER  cheaper (green)
 *   SAME    the same price                    NONE   no earlier price to compare
 */
export function rateTrend(rate, last) {
  const now = Number(rate);
  const before = Number(last?.rate ?? last);
  if (!(now > 0) || !(before > 0)) return { trend: 'NONE', delta: null, deltaPct: null };
  const delta = r2(now - before);
  if (Math.abs(now - before) < SAME) return { trend: 'SAME', delta: 0, deltaPct: 0 };
  return { trend: now > before ? 'HIGHER' : 'LOWER', delta, deltaPct: Math.round(((now - before) / before) * 1000) / 10 };
}

/**
 * Item → its last purchase before `before` (a date), leaving out the order `excludePo`.
 * `uoms` (item → unit) keeps the comparison in the same unit: an earlier line bought in another
 * unit is skipped. Returns Map<itemId, { rate, poId, poNumber, date, supplierName, source }>.
 */
export async function lastPurchases({items=[],supplier,plant,before=null,beforeCreated=null,excludePo=null,uoms=new Map()}={}){
 const ids=[...new Set(items.map(S))].filter(x=>mongoose.isValidObjectId(x));
 const out=new Map();if(!ids.length||!mongoose.isValidObjectId(S(supplier))||!M('PurchaseOrder'))return out;
 const oid=v=>new mongoose.Types.ObjectId(S(v));
 const match={supplier:oid(supplier),status:{$in:['APPROVED','RELEASED','PARTIAL','COMPLETED','CLOSED']},deletedAt:null,'lines.item':{$in:ids.map(oid)}};
 if(plant){if(!mongoose.isValidObjectId(S(plant)))return out;match.plant=oid(plant);}
 if(excludePo&&mongoose.isValidObjectId(S(excludePo)))match._id={$ne:oid(excludePo)};
 if(before){const d=new Date(before);if(!Number.isFinite(d.getTime()))return out;match.$or=[{date:{$lt:d}},...(beforeCreated?[{date:d,createdAt:{$lt:new Date(beforeCreated)}}]:[])];}
 const units=new Map(uoms);const missing=ids.filter(id=>!units.get(id));
 if(missing.length)for(const it of await M('Item').find({_id:{$in:missing}}).select('uom').lean())units.set(S(it._id),it.uom);
 const pairs=ids.filter(id=>mongoose.isValidObjectId(S(units.get(id)))).map(id=>({'lines.item':oid(id),'lines.uom':oid(units.get(id))}));
 if(!pairs.length)return out;
 const rows=await M('PurchaseOrder').aggregate([
 {$match:match},{$unwind:'$lines'},{$match:{$or:pairs,'lines.rate':{$gt:0}}},
 {$group:{_id:{po:'$_id',item:'$lines.item'},row:{$first:{poId:'$_id',poNumber:'$number',date:'$date',createdAt:'$createdAt',supplier:'$supplier',rate:'$lines.rate',discount:'$lines.discountPct',uom:'$lines.uom',plant:'$plant'}},rates:{$addToSet:{rate:'$lines.rate',discount:{$ifNull:['$lines.discountPct',0]}}}}},
 {$sort:{'row.date':-1,'row.createdAt':-1,'_id.po':-1}},
 {$group:{_id:'$_id.item',row:{$first:'$row'},rates:{$first:'$rates'}}}
 ]);
 const sup=await M('Supplier').findById(supplier).select('name').lean();
 for(const x of rows){const v=x.row,rate=netRate(v.rate,v.discount);if(rate==null||x.rates.length!==1)continue;out.set(S(x._id),{...v,rate,supplierName:sup?.name||null,source:'SUPPLIER_PO'});}
 return out;
}
export async function withPriceHistory(po){
 if(!po?.lines?.length)return po;
 const uoms=new Map(po.lines.map(l=>[S(l.item),l.uom?._id||l.uom||null]));
 const last=po.plant?await lastPurchases({items:po.lines.map(l=>l.item),supplier:po.supplier,plant:po.plant,before:po.date||po.createdAt,beforeCreated:po.createdAt,excludePo:po._id,uoms}):new Map();
 return {...po,lines:po.lines.map(l=>{const candidate=last.get(S(l.item));const lp=candidate&&l.uom&&S(candidate.uom)===S(l.uom)?candidate:null;const currentNetRate=netRate(l.rate,l.discountPct);return {...l,currentNetRate,lastPurchase:lp,...rateTrend(currentNetRate,lp)};})};
}

export default { rateTrend, lastPurchases, withPriceHistory };
