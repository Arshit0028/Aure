// Explicit one-order correction. Dry run unless --apply. Requires MongoDB transactions.
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import '../models/index.js';
import { connectDb } from '../config/db.js';
import { transformerSku } from '../services/workOrderBomChoices.js';

const apply = process.argv.includes('--apply');
const model = name => mongoose.model(name);
const name = '630 kVA Distribution Transformer, 11/0.800 kV, Copper wound, Oil type, Outdoor inverter duty';
const same = (a, b) => a && b && String(a) === String(b);
async function correct(session) {
  const find = (type, filter) => model(type).findOne(filter).session(session).lean();
  const plant = (await find('Plant', { code: 'NEMR' }))?._id;
  if (!plant) throw Error('NEMR missing');
  const wo = await find('WorkOrder', { plant, number: 'WO/NEMR/2026/00018' });
  if (!wo) throw Error('Work order missing');
  const so = await find('SalesOrder', { plant, _id: wo.salesOrder, number: 'SO/NEMR/2026/00018' });
  const line = so?.lines.find(l => same(l._id, wo.salesOrderLine));
  const pkg = await find('OrderPackage', { plant, _id: wo.orderPackage, salesOrder: wo.salesOrder, salesOrderLine: wo.salesOrderLine });
  if (!line || !pkg || !same(line.item, wo.item) || !same(pkg.item, wo.item) ||
      !/630\s*KVA.*11\s*\/\s*0\.800\s*KV.*INVERTER DUTY/i.test(line.description))
    throw Error('Order line, rating or package changed');
  const old = await find('Item', { _id: wo.item });
  if (old?.sku === transformerSku) return 'Already corrected';
  if (old?.sku !== 'DT-0630-22KV-CU-OIL' || wo.status !== 'DRAFT' || wo.productionStage !== 'ORDER_RECEIVED' ||
      wo.components?.length || wo.producedQty || wo.bom || wo.pendingBom || wo.designPackage || wo.pendingDesignRevision ||
      wo.designRevision || line.bom || pkg.boms.length || pkg.designs.length || pkg.workOrders.length !== 1 ||
      !same(pkg.workOrders[0], wo._id)) throw Error('Order no longer eligible');
  if (await find('Item', { sku: transformerSku })) throw Error('Target SKU exists. Review before relinking.');
  if (!apply) return 'Dry run OK. Would create ' + transformerSku + ' and relink only ' + wo.number;
  const [product] = await model('Item').create([{
    sku: transformerSku, name, type: 'FG', category: old.category, subCategory: old.subCategory,
    uom: old.uom, isProduct: true, isManufactured: true, isSaleable: false,
    productStatus: 'DRAFT', specifications: line.description, plant,
    specSheet: ['630 kVA', '11/0.800 kV', 'Copper wound', 'Oil immersed', 'Outdoor inverter duty'].map((value, i) =>
      ({ label: ['Rating', 'Voltage', 'Winding', 'Construction', 'Duty'][i], value, sortOrder: i + 1 })),
  }], { session });
  const item = product._id;
  const update = async (type, doc, fields) => {
    const result = await model(type).updateOne({ _id: doc._id, plant }, { $set: fields }, { session });
    if (result.modifiedCount !== 1) throw Error(type + ' changed');
  };
  const key = 'lines.' + so.lines.indexOf(line) + '.';
  await update('SalesOrder', so, { [key + 'item']: item, [key + 'productName']: name, [key + 'productCode']: transformerSku });
  await update('OrderPackage', pkg, { item, itemName: name, itemSku: transformerSku });
  await update('WorkOrder', wo, { item });
  await model('AuditEvent').create([{ action: 'AMEND', module: 'production', plant,
    actorName: 'NEMR 630 inverter correction', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number,
    message: 'Corrected sales line, package and work order to dedicated 11/0.800 kV product',
    before: { item: old._id }, after: { item, salesOrder: so._id, line: line._id, orderPackage: pkg._id },
  }], { session });
  return 'Corrected ' + wo.number;
}
try {
  await connectDb();
  console.log(await mongoose.connection.transaction(correct));
} finally {
  await mongoose.disconnect();
}
