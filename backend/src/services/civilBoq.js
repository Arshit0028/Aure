import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { homePlant, currentPlantScope } from '../tenancy/plantScope.js';
import { catalogueIsolationEnabled, NATIONAL_CODE, sid } from '../tenancy/cataloguePolicy.js';
import { parseCivilRows, civilSummary, verifyContract, hash } from './civilBoqPolicy.js';
import { badRequest, conflict } from '../utils/errors.js';
import { punchManual } from './orderService.js';
const M = name => mongoose.model(name);
const deny = message => Object.assign(new Error(message), { status: 403, statusCode: 403, code: 'CIVIL_PLANT_REQUIRED', expose: true });
export async function requireNationalPlant() {
  if (!catalogueIsolationEnabled()) throw deny('National catalogue isolation is not enabled. Ask the administrator to complete the rollout check.');
  const scope = await currentPlantScope(), id = await homePlant();
  if (!scope || scope.ids.length !== 1 || !id || sid(scope.ids[0]) !== sid(id)) throw deny('Select National Industries as your working plant.');
  const plant = await M('Plant').findOne({ _id: id, code: NATIONAL_CODE, isActive: { $ne: false } }).select('code name gstin').lean();
  if (!plant) throw deny('The civil order importer is available only in the National plant.');
  return plant;
}
export function readCivilWorkbook(file) {
  if (!file?.buffer?.length || !/\.xlsx$/i.test(file.originalname || '')) throw badRequest('Choose an .xlsx Order Punch workbook.');
  let wb; try { wb = XLSX.read(file.buffer, { type: 'buffer', sheets: ['Order Punch'], sheetRows: 502, cellFormula: true }); } catch { throw badRequest('Unable to read the Excel workbook.'); }
  const ws = wb.Sheets['Order Punch']; if (!ws || !ws['!ref']) throw badRequest('The workbook must contain an Order Punch sheet.');
  const bounds = XLSX.utils.decode_range(ws['!fullref'] || ws['!ref']);
  if (bounds.e.r > 500 || bounds.e.c > 6 || bounds.s.r !== 0 || bounds.s.c !== 0) throw badRequest('Order Punch must be a plain seven-column sheet with at most 500 rows of data.');
  if (Object.entries(ws).some(([key, value]) => !key.startsWith('!') && value?.f)) throw badRequest('Paste literal values into Order Punch. Formulas are not accepted in an order import.');
  return parseCivilRows(XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true }));
}
export async function previewCivil(file, session = null) {
  const plant = await requireNationalPlant(); const rows = readCivilWorkbook(file);
  const products = await M('Item').find({ plant: plant._id, sku: { $in: rows.map(r => r.code) } })
    .select('sku name type plant isActive isProduct isSaleable productStatus isSerialTracked isManufactured uom tax updatedAt')
    .populate('uom', 'code isActive').populate('tax', 'rate isActive').session(session).lean();
  const byCode = new Map(products.map(p => [p.sku, p]));
  const checks = rows.map(r => {
    const p = byCode.get(r.code); const errors = [];
    if (!p) errors.push('No matching National product. Create/verify ownership in National Product Master.');
    else {
      if (!p.isActive || !p.isProduct || !p.isSaleable || p.productStatus !== 'ACTIVE') errors.push('Product must be active and saleable.');
      if (p.type !== 'SERVICE' || p.isManufactured || p.isSerialTracked) errors.push('Civil product must be a non-serialized, non-manufactured SERVICE.');
      if (!p.uom || p.uom.isActive === false || String(p.uom.code).toUpperCase() !== r.uom) errors.push('Product UOM differs from workbook.');
      if (!p.tax || p.tax.isActive === false || Number(p.tax.rate) !== r.gst) errors.push('Product GST differs from workbook.');
    }
    return { ...r, product: p ? { id: sid(p), name: p.name, uom: sid(p.uom), tax: sid(p.tax), version: p.updatedAt } : null, errors };
  });
  const summary = civilSummary(rows);
  return { plant: { id: sid(plant), code: plant.code, name: plant.name }, rows: checks, summary, ready: checks.every(r => !r.errors.length), token: hash({ plant: sid(plant), checks, summary }) };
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
  const lines = preview.rows.map(r => ({ item: r.product.id, description: r.description, quantity: r.quantity, rate: r.rate, uom: r.product.uom, tax: r.product.tax, taxRate: r.gst, remarks: `Civil BOQ row ${r.row}; contractual amount INR ${r.amount.toFixed(2)}` }));
  const payload = { customer: customer._id, customerPoNumber: po, placeOfSupply: customerState, customerGstin: customer.gstin, currency: 'INR', lines, notes: `Civil work schedule: ${schedule}. Measured activities are not a material BOM; approved takeoff required.` };
  const control = { civilImportKey: key, civilCompanyState: supplierState, civilImportSource: String(file.originalname).slice(0, 200), civilScheduleReference: schedule, civilContractSubtotal: preview.summary.subtotal, civilContractTax: preview.summary.tax, civilContractTotal: preview.summary.total, plant: plant._id };
  const result = await punchManual({ payload, actor, session, civilControl: control });
  const o = result.order; verifyContract({ subtotal: o.subTotal, tax: o.taxTotal, total: o.grandTotal }, body.contract);
  if (sid(o.plant) !== sid(plant) || o.lines.length !== lines.length) throw conflict('Saved order did not reconcile to the verified National BOQ. Transaction rolled back.');
  return result;
}
