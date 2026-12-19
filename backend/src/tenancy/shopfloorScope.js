import mongoose from 'mongoose';
import { insertManySession } from './insertManyContext.js';
import { allowedFloors, ownsAll, assignedPurchaseRequisition } from './shopfloorPolicy.js';

let getStore = () => null;
export function bindStore(fn) { getStore = fn; }
const models = {
  WorkOrder: 'item', Bom: 'item', OrderPackage: 'item', ProductSerial: 'item',
  MaterialIssue: 'workOrder', ProductionEntry: 'workOrder', JobCard: 'workOrder',
  WoBomChange: 'workOrder', ReworkOrder: 'workOrder', WoCostSheet: 'workOrder',
  DesignPackage: 'design', DesignRevision: 'package', OrderInquiry: 'inquiry',
  SalesOrder: 'lines', Quotation: 'lines', Inspection: 'inspection', Ncr: 'workOrder',
  MaterialRequest: 'requisition', StoreRequisition: 'workOrder',
};
const fields = {
  item: ['item'], workOrder: ['workOrder'], requisition: ['workOrder','procurementDivision'], design: ['item','workOrder'],
  package: ['package'], lines: ['lines'], inquiry: ['productLine','lines'],
  inspection: ['referenceType','referenceId','item'],
};
const OPS = ['find','findOne','countDocuments','count','distinct','findOneAndUpdate','findOneAndDelete','findOneAndReplace','updateOne','updateMany','deleteOne','deleteMany','replaceOne'];
const DENY = { _id: { $in: [] } };
const S = x => String(x?._id || x || '');
const forbidden = () => Object.assign(new Error('This record is outside your assigned shop floor, or its product is not mapped. Ask management to verify your assignment.'), { status:403,statusCode:403,code:'SHOPFLOOR_FORBIDDEN',expose:true });
function active() {
  const store = getStore();
  if (!store?.req?.user || store.bypass > 0) return null;
  return allowedFloors(store.req.user);
}
async function catalog(keys, session) {
  if (!keys.length) return [];
  const store = getStore();
  // Request-local only: never share authorization decisions between users or transactions.
  if (!session && store?.shopfloorItemIds) return store.shopfloorItemIds;
  const run = async () => {
    const { shopfloorOf, nationalFloorPlantId } = await import('../services/shopfloors.js');
    const national = await nationalFloorPlantId();
    const items = await mongoose.model('Item').collection.find({}, {
      projection: { _id:1, plant:1, category:1, subCategory:1, specSheet:1, name:1, specifications:1 },
      ...(session ? {session} : {}),
    }).toArray();
    return items.filter(i => keys.includes(shopfloorOf(i,national).key)).map(i => i._id);
  };
  if (!session && store) return (store.shopfloorItemIds = run());
  return run();
}
async function ids(name, filter, session) {
  const m = mongoose.models[name];
  if (!m) return [];
  return m.collection.distinct('_id', filter, session ? {session} : {});
}
async function constraints(kind, keys, session) {
  if (kind === 'requisition') {
    const base=await constraints('workOrder',keys,session);
    const assigned=assignedPurchaseRequisition(getStore()?.req?.user);
    const manual={workOrder:null,procurementDivision:{$in:keys}};
    return {filter:{$or:[base.filter,manual,...(assigned?[assigned]:[])]},
      permits:d=>base.permits(d)||(!d.workOrder&&keys.includes(d.procurementDivision)),assigned};
  }
  if (!keys.length) return { filter: DENY, permits: () => false };
  const itemIds = await catalog(keys, session);
  const allowed = new Set(itemIds.map(S));
  const itemFilter = {item: {$in:itemIds}};
  if (kind === 'item') return {filter:itemFilter, permits:d=>allowed.has(S(d.item))};
  if (kind === 'lines') return {
    filter: {$and:[{'lines.0':{$exists:true}},{lines:{$not:{$elemMatch:{item:{$nin:itemIds}}}}}]},
    permits:d=>ownsAll((d.lines||[]).map(x=>x.item),allowed),
  };
  if (kind === 'inquiry') return {
    filter: {$and:[{productLine:{$in:keys}},{lines:{$not:{$elemMatch:{product:{$exists:true,$nin:[...itemIds,null]}}}}}]},
    permits:d=>keys.includes(d.productLine) && (d.lines||[]).every(l=>!l.product||allowed.has(S(l.product))),
  };
  const woIds = await ids('WorkOrder',itemFilter,session);
  const woSet = new Set(woIds.map(S));
  const woFilter = {workOrder:{$in:woIds}};
  if (kind === 'workOrder') return {filter:woFilter,permits:d=>woSet.has(S(d.workOrder))};
  if (kind === 'inspection') {
    const entryIds = await ids('ProductionEntry',woFilter,session);
    const entries = new Set(entryIds.map(S));
    return {filter:{$or:[{referenceType:'WorkOrder',referenceId:{$in:woIds}},{referenceType:'ProductionEntry',referenceId:{$in:entryIds}}]},
      permits:d=>d.referenceType==='WorkOrder'?woSet.has(S(d.referenceId)):d.referenceType==='ProductionEntry'&&entries.has(S(d.referenceId))};
  }
  const designFilter = {$or:[{$and:[woFilter,{$or:[{item:null},itemFilter]}]},{$and:[{workOrder:null},itemFilter]}]};
  if (kind === 'design') return {filter:designFilter,permits:d=>d.workOrder ? woSet.has(S(d.workOrder)) && (!d.item||allowed.has(S(d.item))) : allowed.has(S(d.item))};
  const pkgIds = await ids('DesignPackage',designFilter,session);
  const pkgSet = new Set(pkgIds.map(S));
  return {filter:{package:{$in:pkgIds}},permits:d=>pkgSet.has(S(d.package))};
}
function touches(update, paths) {
  if (!update || Array.isArray(update)) return Boolean(update);
  for (const [key,val] of Object.entries(update)) {
    if (key.startsWith('$')) {
      if (key === '$rename' && Object.values(val || {}).some(x=>paths.some(p=>String(x)===p||String(x).startsWith(p+'.')))) return true;
      if (val && typeof val === 'object' && touches(val,paths)) return true;
    } else if (paths.some(p=>key===p||key.startsWith(p+'.'))) return true;
  }
  return false;
}
export function install(name,schema) {
  const kind=models[name];
  if (!kind || schema.$shopfloorScoped) return;
  schema.$shopfloorScoped=true;
  schema.pre(OPS,{query:true,document:false},async function(){
    const keys=active();
    if (keys===null || this.getOptions?.().skipShopfloorScope===true) return;
    const c=await constraints(kind,keys,this.getOptions?.().session);
    this.and([c.filter]);
    if (this.getOptions?.().upsert || ['replaceOne','findOneAndReplace'].includes(this.op) || touches(this.getUpdate?.(),fields[kind])) throw forbidden();
  });
  schema.pre('aggregate',async function(){
    const keys=active();
    if (keys===null || this.options?.skipShopfloorScope===true) return;
    const c=await constraints(kind,keys,this.options?.session);
    const p=this.pipeline();
    if (p[0]?.$geoNear || p[0]?.$search || p[0]?.$vectorSearch) throw forbidden();
    p.unshift({$match:c.filter});
  });
  schema.pre('save',async function(){
    const keys=active();
    if (keys===null) return;
    const c=await constraints(kind,keys,this.$session());
    if (c.permits(this)) return;
    // The exception is based on the persisted assignment, not a modified/new document.
    // A buyer cannot move the requisition to a different work order or product line.
    if (kind==='requisition' && c.assigned && !this.isNew && !this.isModified('workOrder') && !this.isModified('procurementDivision')) {
      const existing=await this.constructor.collection.findOne({_id:this._id,...c.assigned},{projection:{_id:1},...(this.$session()?{session:this.$session()}: {})});
      if(existing)return;
    }
    throw forbidden();
  });
  schema.pre('insertMany',async function(docs){
    const keys=active();
    if(keys===null) return;
    const c=await constraints(kind,keys,insertManySession());
    if([].concat(docs||[]).some(d=>!c.permits(d))) throw forbidden();
  });
}

