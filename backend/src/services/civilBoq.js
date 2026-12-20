import { NATIONAL_CODES } from '../tenancy/plantCodes.js';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { homePlant, currentPlantScope } from '../tenancy/plantScope.js';
import { catalogueIsolationEnabled, sid } from '../tenancy/cataloguePolicy.js';
import { parseCivilRows, parseCivilMaterialRows, civilWorkSku, civilSummary, verifyContract, hash } from './civilBoqPolicy.js';
import { badRequest, conflict } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { punchManual } from './orderService.js';
const M = name => mongoose.model(name);
const deny = message => Object.assign(new Error(message), { status: 403, statusCode: 403, code: 'CIVIL_PLANT_REQUIRED', expose: true });
export async function requireNationalPlant() {
  if (!catalogueIsolationEnabled()) throw deny('National catalogue isolation is not enabled. Ask the administrator to complete the rollout check.');
  const scope = await currentPlantScope(), id = await homePlant();
  if (!scope || scope.ids.length !== 1 || !id || sid(scope.ids[0]) !== sid(id)) throw deny('Select National Industries as your working plant.');
  const plant = await M('Plant').findOne({ _id: id, code: { $in: NATIONAL_CODES }, isActive: { $ne: false } }).select('code name gstin').lean();
  if (!plant) throw deny('The civil order importer is available only in the National plant.');
  return plant;
}
export function readCivilContract(file) {
  if (!file?.buffer?.length || !/\.xlsx$/i.test(file.originalname || '')) throw badRequest('Choose an .xlsx Order Punch workbook.');
  let wb; try { wb = XLSX.read(file.buffer, { type: 'buffer', sheets: ['Order Punch','Material BOM'], sheetRows: 1502, cellFormula: true }); } catch { throw badRequest('Unable to read the Excel workbook.'); }
  const read=(name,maxRows,maxCols,required)=>{
    const ws=wb.Sheets[name];if(!ws||!ws['!ref']){if(required)throw badRequest(`The workbook must contain an ${name} sheet.`);return null;}
    const bounds=XLSX.utils.decode_range(ws['!fullref']||ws['!ref']);
    if(bounds.e.r>maxRows||bounds.e.c>=maxCols||bounds.s.r!==0||bounds.s.c!==0)throw badRequest(`${name} must start at A1, have ${maxCols} columns and at most ${maxRows} data lines.`);
    if(Object.entries(ws).some(([key,value])=>!key.startsWith('!')&&value?.f))throw badRequest(`Paste literal values into ${name}; formulas are not accepted.`);
    return XLSX.utils.sheet_to_json(ws,{header:1,raw:true,defval:null,blankrows:true});
  };
  const rows=parseCivilRows(read('Order Punch',500,7,true));
  return {rows,materials:parseCivilMaterialRows(read('Material BOM',1500,5,false),rows)};
}
export const readCivilWorkbook = file => readCivilContract(file).rows;
export async function previewCivil(file, session = null) {
  const plant = await requireNationalPlant(); const {rows,materials}=readCivilContract(file);
  const codes=rows.map(r=>r.code), alternatives=codes.map(civilWorkSku);
  const products = await M('Item').find({ plant: plant._id, $or:[{sku:{$in:[...codes,...alternatives]}},{civilSourceCode:{$in:codes}}] })
    .select('sku civilSourceCode name type plant isActive isProduct isSaleable productStatus isSerialTracked isManufactured uom tax updatedAt')
    .populate('uom', 'code isActive').populate('tax', 'rate isActive').session(session).lean();
  const byCode=new Map(products.map(p=>[p.sku,p]));
  // Global uniqueness probe returns only requested SKU strings; never retrieves
  // or exposes another plant's item identities, quantities or ownership.
  const occupied=new Set((await M('Item').collection.find({sku:{$in:[...codes,...alternatives]}},{projection:{_id:0,sku:1},...(session?{session}:{})}).toArray()).map(p=>p.sku));
  const units=await M('Uom').find({code:{$in:[...new Set(rows.map(r=>r.uom))]},isActive:true}).select('code').session(session).lean();
  const taxes=await M('Tax').find({rate:{$in:[...new Set(rows.map(r=>r.gst))]},type:'GST',isActive:true}).select('rate code').session(session).lean();
  const matItems=materials.length?await M('Item').find({plant:plant._id,sku:{$in:materials.map(m=>m.material)},isProduct:false,isActive:true,type:{$in:['RAW','CONSUMABLE','SPARE']}}).select('sku name uom updatedAt').populate('uom','code isActive').session(session).lean():[];
  const matByCode=new Map(matItems.map(m=>[m.sku,m]));
  const groups=new Map();
  for(const m of materials){const item=matByCode.get(m.material);const errors=[];if(!item)errors.push('No matching active National Store material.');else if(!item.uom||item.uom.isActive===false||String(item.uom.code).toUpperCase()!==m.uom)errors.push('Material UOM differs from Store Item Master.'); const list=groups.get(m.code)||[];list.push({...m,item:item?{id:sid(item),name:item.name,version:item.updatedAt}:null,errors});groups.set(m.code,list);}
  const approved=products.length?await M('Bom').find({plant:plant._id,item:{$in:products.map(p=>p._id)},isDefault:true,status:'APPROVED',isActive:true}).select('item number code version quantity components.item components.quantity components.uom components.scrapPct updatedAt').populate({path:'components.item',select:'sku name plant isActive',match:{plant:plant._id,isActive:true}}).populate('components.uom','code').session(session).lean():[];
  const checks = rows.map(r => {
    const exact=byCode.get(r.code), mapped=products.filter(p=>p.civilSourceCode===r.code&&p.sku!==r.code);
    const p=exact||(mapped.length===1?mapped[0]:null); const errors=[];let create=null;
    if(mapped.length>1||(exact&&mapped.length))errors.push('Multiple National work products match this contract code. Resolve in Product Master.');
    if (!p && !errors.length) {
      const sku=occupied.has(r.code)?civilWorkSku(r.code):r.code, uom=units.find(u=>u.code===r.uom), tax=taxes.filter(t=>Number(t.rate)===r.gst);
      if(occupied.has(sku))errors.push('Proposed National SKU is unavailable. Use a distinct verified work code.');
      else if(!uom)errors.push(`Active UOM ${r.uom} is missing. Configure it in Unit Master.`);
      else if(tax.length!==1)errors.push(`Configure one active GST tax master at ${r.gst}% before creating this service.`);
      else create={sku,uom:sid(uom),tax:sid(tax[0]),taxCode:tax[0].code};
      if(create)errors.push('Missing National work product. Review and create a SERVICE product.');
    }
    else {
      if (p&&(!p.isActive || !p.isProduct || !p.isSaleable || p.productStatus !== 'ACTIVE')) errors.push('Product must be active and saleable.');
      if(p){
      if (p.type !== 'SERVICE' || p.isManufactured || p.isSerialTracked) errors.push('Civil product must be a non-serialized, non-manufactured SERVICE.');
      if (!p.uom || p.uom.isActive === false || String(p.uom.code).toUpperCase() !== r.uom) errors.push('Product UOM differs from workbook.');
      if (!p.tax || p.tax.isActive === false || Number(p.tax.rate) !== r.gst) errors.push('Product GST differs from workbook.');
      if(p.civilSourceCode&&p.civilSourceCode!==r.code)errors.push('National product was created for a different contract work code.');
      if(p.civilSourceCode===r.code&&String(p.name).trim().replace(/\s+/g,' ')!==r.description.trim().replace(/\s+/g,' '))errors.push('Previously created work product description differs from this contract. Review the code in National Product Master.');
      }
    }
    const takeoff=groups.get(r.code)||[], boms=p?approved.filter(b=>sid(b.item)===sid(p)):[];
    const bom=boms.length===1?boms[0]:null;
    const approvedBom=bom?{id:sid(bom),label:bom.number||bom.code,version:bom.version,basis:bom.quantity,components:bom.components?.length||0,updatedAt:bom.updatedAt,lines:(bom.components||[]).filter(c=>c.item&&sid(c.item.plant)===sid(plant)).map(c=>({code:c.item.sku,name:c.item.name,quantity:c.quantity,unit:c.uom?.code||null,scrapPct:c.scrapPct||0})),warning:(bom.components||[]).some(c=>!c.item||sid(c.item.plant)!==sid(plant))?'Some BOM components are unavailable in the National catalogue. Verify the approved revision.':null}:null;
    if(takeoff.some(m=>m.errors.length))errors.push('Resolve the explicit material takeoff rows in National Store Item Master.');
    return { ...r, product: p ? { id: sid(p), sku:p.sku, name: p.name, uom: sid(p.uom), tax: sid(p.tax), version: p.updatedAt } : null, create, takeoff, approvedBom, errors };
  });
  const summary = civilSummary(rows);
  const proposed=checks.filter(r=>r.create);const unique=new Set(proposed.map(r=>r.create.sku));
  if(unique.size!==proposed.length||proposed.some(r=>r.create.sku!==r.code&&codes.includes(r.create.sku)))throw conflict('Proposed National service SKU conflicts with another contract work code. Use distinct codes.');
  return { plant: { id: sid(plant), code: plant.code, name: plant.name }, rows: checks, summary, ready: checks.every(r => !r.errors.length), creatable:proposed.length, materialCount:materials.length, token: hash({ plant: sid(plant), checks, summary }) };
}

/** Explicit review step; creates only new National service records. Never edits or adopts legacy SKUs. */
export async function createCivilProducts({file,body,actor,session}) {
  if(!session?.inTransaction())throw conflict('Product setup requires a database transaction.');
  const preview=await previewCivil(file,session);
  if(body?.confirmed!==true||body.token!==preview.token)throw conflict('Review the current work products and explicitly approve their creation.');
  verifyContract(preview.summary,body.contract);
  const candidates=preview.rows.filter(r=>r.create);
  if(!candidates.length)throw conflict('No verified missing work products can be created. Check unit and GST masters.');
  const indexes=await M('Item').collection.indexes();
  if(!indexes.some(i=>i.unique&&i.key?.sku===1&&Object.keys(i.key).length===1))throw conflict('Global SKU uniqueness index is not ready. Ask the administrator.');
  for(const r of candidates){
    const [item]=await M('Item').create([{sku:r.create.sku,civilSourceCode:r.code,name:r.description,description:r.description,type:'SERVICE',isProduct:true,isSaleable:true,isManufactured:false,isSerialTracked:false,productStatus:'ACTIVE',isActive:true,uom:r.create.uom,tax:r.create.tax,category:'Civil work',plant:preview.plant.id,createdBy:actor._id,updatedBy:actor._id}],{session});
    if(sid(item.plant)!==preview.plant.id)throw conflict('New work product did not receive National ownership. Setup rolled back.');
    await recordAudit({action:'CREATE',module:'sales',entityType:'Item',entityId:item._id,entityNumber:item.sku,actor,message:'National civil work product created from reviewed contract code '+r.code},session);
  }
  return {created:candidates.length};
}
export async function createCivilOrder({ file, body, actor, session }) {
  if (!session?.inTransaction()) throw conflict('Civil orders require a database transaction.');
  const preview = await previewCivil(file, session);
  const indexes = await M('SalesOrder').collection.indexes();
  if(!indexes.some(i=>i.unique && i.sparse && i.key?.civilImportKey===1 && Object.keys(i.key).length===1)) throw conflict('Civil duplicate-prevention index is not ready. Ask the administrator to complete the deployment check.');
  if (!preview.ready || body.token !== preview.token) throw conflict('Workbook or National product master changed, or a row is blocked. Review a fresh preview.');
  verifyContract(preview.summary, body.contract);
  const po = String(body.customerPoNumber || '').trim(); const schedule = String(body.scheduleReference || '').trim();
  if (!mongoose.isValidObjectId(body.customer) || !po || po.length > 120 || !schedule || schedule.length > 100) throw badRequest('Choose customer, PO/LOA number and schedule reference.');
  const customer = await M('Customer').findOne({ _id: body.customer, isActive: { $ne: false } }).select('gstin stateCode').session(session).lean();
  const plant = await requireNationalPlant();
  const supplierState = String(plant.gstin || '').slice(0, 2), customerState = String(body.placeOfSupply || '').trim();
  if (!customer || !/^\d{2}$/.test(supplierState) || !/^\d{2}$/.test(customerState)) throw badRequest('Verify National plant GSTIN and enter the place-of-supply state code for the works before punching.');
  const key = hash([sid(plant), sid(customer), po.toUpperCase().replace(/\s+/g, ' '), schedule.toUpperCase().replace(/\s+/g, ' ')]);
  if (await M('SalesOrder').exists({ plant: plant._id, civilImportKey: key }).session(session)) throw conflict('An order for this customer, PO and schedule was already imported. Review the existing register.');
  const lines = preview.rows.map(r => ({ item: r.product.id, description: r.description, quantity: r.quantity, rate: r.rate, uom: r.product.uom, tax: r.product.tax, taxRate: r.gst, civilSourceCode:r.code, civilTakeoff:r.takeoff.map(m=>({item:m.item.id,material:m.material,name:m.item.name,quantityPerUnit:m.quantityPerUnit,uom:m.uom,sourceReference:m.sourceReference})), remarks: `Civil BOQ row ${r.row}; contract work code ${r.code}; contractual amount INR ${r.amount.toFixed(2)}` }));
  const payload = { customer: customer._id, customerPoNumber: po, placeOfSupply: customerState, customerGstin: customer.gstin, currency: 'INR', lines, notes: `Civil work schedule: ${schedule}. Measured activities are not a material BOM; approved takeoff required.` };
  const control = { civilImportKey: key, civilCompanyState: supplierState, civilImportSource: String(file.originalname).slice(0, 200), civilScheduleReference: schedule, civilContractSubtotal: preview.summary.subtotal, civilContractTax: preview.summary.tax, civilContractTotal: preview.summary.total, plant: plant._id };
  const result = await punchManual({ payload, actor, session, civilControl: control });
  const o = result.order; verifyContract({ subtotal: o.subTotal, tax: o.taxTotal, total: o.grandTotal }, body.contract);
  if (sid(o.plant) !== sid(plant) || o.lines.length !== lines.length) throw conflict('Saved order did not reconcile to the verified National BOQ. Transaction rolled back.');
  return result;
}

