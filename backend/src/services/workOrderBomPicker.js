import mongoose from 'mongoose';
import { Bom, WorkOrder, Item } from '../models/index.js';
import { notFound } from '../utils/errors.js';
import { attachmentProblem, productMismatch, reviewTemplate, transformerSku } from './workOrderBomChoices.js';

export async function workOrderBomPicker(id) {
  const wo = await WorkOrder.findById(id).select('number plant item customer orderPackage bom pendingBom').lean();
  if (!wo) throw notFound('Work order not found');
  const product = await Item.findById(wo.item).select('sku name').lean();
  if (!product) throw notFound('Work order product not found');
  if (wo.bom || wo.pendingBom) return { locked: true };
  const mismatch = productMismatch(wo, product.sku);
  const rows = mismatch ? [] : await Bom.find({ item: wo.item, status: 'APPROVED', isActive: { $ne: false } })
    .select('number code version status isActive kind item plant customer orderPackage components.item isDefault')
    .sort({ isDefault: -1, version: -1 }).lean();
  const choices = [];
  for (const row of rows) {
    const issue = attachmentProblem(wo, row, product.sku);
    if (issue) continue;
    choices.push({ id: row._id, number: row.number || row.code, version: row.version,
      count: row.components.length, scope: row.orderPackage ? 'Order package' : row.isDefault ? 'Default' : 'Library' });
  }
  let draft = null;
  if ((mismatch || product.sku === transformerSku) && wo.plant) {
    const plant = await mongoose.model('Plant').findById(wo.plant).select('code').lean();
    const template = reviewTemplate(plant?.code, transformerSku);
    if (template) {
      const materials = await Item.find({ sku: { $in: template.skus }, isActive: { $ne: false },
        plant: { $in: [wo.plant, null] } }).select('sku name uom').populate('uom', 'code').sort({ sku: 1 }).lean();
      const found = new Set(materials.filter(m => m.uom?.code).map(m => m.sku));
      if (materials.length === template.skus.length && template.skus.every(s => found.has(s))) {
        draft = { notes: template.notes, components: materials.map(m => ({
          item: m._id, name: m.name, sku: m.sku, unit: m.uom.code, quantity: '', scrapPct: '0', rate: '', isCritical: false,
        })) };
      } else {
        draft = { error: 'Missing, duplicate or inactive Item Master materials or units. Check the 11/0.800 kV template before use.' };
      }
    }
  }
  return { product, choices, draft, mismatch };
}
