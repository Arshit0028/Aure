import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { nationalFloorKey } from '../tenancy/shopfloorPolicy.js';
import { NATIONAL_CODE } from '../tenancy/cataloguePolicy.js';

/**
 * NEMR's product catalogue, as the Product Master holds it.
 *
 * The Product Master IS the Item master (one master, two readers): a product
 * is an Item with isSaleable / isManufactured set. So every product imported
 * here is automatically in the store's Item master too — same row, same SKU,
 * same unit — and BOMs, stock and work orders reach it the usual way.
 *
 * How the workbook maps onto an Item:
 *
 *   category      group name      Transformer · Compact Sub-Station · MV (HT) Panel · LV (LT) Panel · Bus Duct
 *   subCategory   product family  Distribution Transformer · Power Transformer · 33kV MV Panel …
 *   specSheet     the filters     Group · Product · Rating · Winding · Construction · Type
 *
 * The quotation picker filters on exactly those: Group → Product → Rating →
 * Winding → Construction, each list narrowed by the choices before it.
 *
 * No voltage ratio (round 105): the salesperson writes it on the quotation line, any value, so a
 * product is one rating / winding / construction whatever voltage it is built for. The NEMR list
 * names a voltage for each rating; it is dropped, and two rows that differ only by voltage are one
 * product (the first row's code is kept, so a code already on the master is matched, not doubled).
 *
 * Distribution transformers: the sheet says "Oil Type / Dry Type applies to
 * all", so each listed rating exists twice — oil-immersed and dry type. They
 * are separate products because they have different BOMs, prices and HSN
 * headings. Power transformers (33/11 kV, MVA class) are taken as oil-immersed.
 */

/* ------------------------------------------------------------------------ *
 * Building rows (pure — tested)
 * ------------------------------------------------------------------------ */

/** "3.15 MVA" → 3150, "63 KVA" → 63 (kVA). */
export function ratingKva(text) {
  const m = /([\d.]+)\s*(MVA|KVA)/i.exec(String(text || ''));
  if (!m) return null;
  return Math.round(Number(m[1]) * (m[2].toUpperCase() === 'MVA' ? 1000 : 1) * 100) / 100;
}
/* Ratings keep the sheet's own unit: power transformers in MVA, distribution in kVA. */
const ratingLabel = (kva, unit = 'kVA') => (unit === 'MVA' ? `${Math.round((kva / 1000) * 1000) / 1000} MVA` : `${kva} kVA`);
const hvKv = (ratio) => Number(/^([\d.]+)\s*\//.exec(String(ratio || ''))?.[1] || 0);

/**
 * HS headings for transformers (Customs Tariff 8504): liquid dielectric by kVA
 * (8504 21 / 22 / 23), dry type by kVA (8504 31 / 32 / 33 / 34). Panels, bus
 * ducts, sub-stations and stabilisers are left blank for accounts to set.
 */
export function transformerHsn(kva, construction) {
  if (!kva) return undefined;
  if (construction === 'Oil immersed') return kva <= 650 ? '85042100' : kva <= 10000 ? '85042200' : '85042300';
  return kva <= 1 ? '85043100' : kva <= 16 ? '85043200' : kva <= 500 ? '85043300' : '85043400';
}

const spec = (pairs) => pairs.filter(([, v]) => v != null && String(v).trim() !== '').map(([label, value], i) => ({ label, value: String(value), sortOrder: i + 1 }));

/** Product Master rows for the whole workbook. */
export function buildCatalog(data) {
  const out = [];
  const group = (g) => `${g} – ${data.groups[g]}`;

  for (const r of data.powerTransformers) {
    const kva = ratingKva(r.rating);
    const construction = 'Oil immersed';
    const winding = /alum/i.test(r.winding) ? 'Aluminium' : 'Copper';
    out.push({
      sku: `PT-${String(kva).replace('.', '_')}-${hvKv(r.voltageRatio)}KV-${winding === 'Copper' ? 'CU' : 'AL'}`,
      name: `${ratingLabel(kva, 'MVA')} Power Transformer`,
      category: data.groups.A, subCategory: 'Power Transformer',
      hsnSac: transformerHsn(kva, construction), kva,
      specSheet: spec([['Group', group('A')], ['Product', 'Power Transformer'], ['Rating', ratingLabel(kva, 'MVA')], ['Winding', `${winding} wound`], ['Construction', construction]]),
      specifications: `${ratingLabel(kva, 'MVA')}, ${winding.toLowerCase()}-wound, oil-immersed power transformer.`,
    });
  }

  for (const r of data.distributionTransformers) {
    const kva = ratingKva(r.rating);
    const winding = /alum/i.test(r.winding) ? 'Aluminium' : 'Copper';
    for (const construction of ['Oil immersed', 'Dry type']) {
      out.push({
        sku: `DT-${String(kva).padStart(4, '0')}-${hvKv(r.voltageRatio)}KV-${winding === 'Copper' ? 'CU' : 'AL'}-${construction === 'Dry type' ? 'DRY' : 'OIL'}`,
        name: `${ratingLabel(kva)} Distribution Transformer, ${winding} wound, ${construction === 'Dry type' ? 'Dry type' : 'Oil type'}`,
        category: data.groups.A, subCategory: 'Distribution Transformer',
        hsnSac: transformerHsn(kva, construction), kva,
        specSheet: spec([['Group', group('A')], ['Product', 'Distribution Transformer'], ['Rating', ratingLabel(kva)], ['Winding', `${winding} wound`], ['Construction', construction]]),
        specifications: `${ratingLabel(kva)}, ${winding.toLowerCase()}-wound, ${construction === 'Dry type' ? 'dry type (cast resin / VPI)' : 'oil-immersed'} distribution transformer.`,
      });
    }
  }

  /* Everything else: one product per row of the overview, servo stabilisers split by type. */
  const CODES = {
    'Inverter Duty Transformer': 'TRF-INVERTER-DUTY', 'Furnace Duty Transformer': 'TRF-FURNACE-DUTY',
    'Compact Sub-Station': 'CSS-COMPACT', 'Portable Sub-Station': 'CSS-PORTABLE',
    'C&R Panels for Substation upto 220kV': 'MVP-CRP-220KV', '33kV MV Panel': 'MVP-33KV', '11kV MV Panel': 'MVP-11KV',
    '33kV Kiosk': 'MVP-KIOSK-33KV', '11kV Kiosk': 'MVP-KIOSK-11KV', '11kV LBS Panel': 'MVP-LBS-11KV', 'Metering Cubicle': 'MVP-METERING',
    'Main LT Panel': 'LTP-MAIN', 'DG Sync. Panel': 'LTP-DG-SYNC', 'DG AMF Panel': 'LTP-DG-AMF', 'PCC Panel': 'LTP-PCC', 'MCC Panel': 'LTP-MCC',
    'Lighting Control Panel': 'LTP-LIGHTING', 'Fire Protection Panel': 'LTP-FIRE', 'Distribution Panel': 'LTP-DISTRIBUTION',
    'Bay Marshalling Kiosk': 'LTP-BMK', 'Junction Boxes': 'LTP-JUNCTION-BOX', '800V Solar DB Panels': 'LTP-SOLAR-DB-800V',
    'Air Insulated Busduct': 'BD-AIR-INSULATED', 'Sandwich Type Busduct': 'BD-SANDWICH',
  };
  const sheetFor = { B: 'B Compact Sub-Station', C: 'C MV (HT) Panel', D: 'D LV (LT) Panel', E: 'E Bus Duct' };
  for (const r of data.overview) {
    if (['Power Transformer', 'Distribution Transformer'].includes(r.product)) continue;
    const detail = (data.sheetRemarks?.[sheetFor[r.group]] || {})[r.product] || '';
    const note = /confirm spelling|see sheet/i.test(detail) ? '' : detail;
    if (r.product === 'Servo Stabalizer') { // spelled so on the sheet
      for (const t of ['Unbalanced', 'Balanced']) {
        out.push({
          sku: `SERVO-${t === 'Balanced' ? 'BAL' : 'UNBAL'}`, name: `Servo Stabiliser, ${t} type`,
          category: data.groups.A, subCategory: 'Servo Stabiliser',
          specSheet: spec([['Group', group('A')], ['Product', 'Servo Stabiliser'], ['Type', `${t} type`]]),
          specifications: `Servo-controlled voltage stabiliser, ${t.toLowerCase()} type.`,
        });
      }
      continue;
    }
    const sku = CODES[r.product];
    if (!sku) throw new Error(`No product code for "${r.product}" — add it to CODES in productCatalog.js.`);
    out.push({
      sku, name: r.product, category: r.groupName, subCategory: r.product,
      specSheet: spec([['Group', group(r.group)], ['Product', r.product], ['Description', note]]),
      specifications: note ? `${r.product} — ${note}.` : r.product,
    });
  }

  /* Rows that differ only by voltage are now the same product: the first one stands. */
  const same = new Set();
  const unique = out.filter((p) => {
    const key = `${p.subCategory}|${p.name}|${JSON.stringify(p.specSheet.map((x) => [x.label, x.value]))}`;
    if (same.has(key)) return false;
    same.add(key);
    return true;
  });
  const seen = new Set();
  for (const p of unique) {
    if (seen.has(p.sku)) throw new Error(`Duplicate product code ${p.sku}`);
    seen.add(p.sku);
  }
  return unique;
}

/* ------------------------------------------------------------------------ *
 * Cascading filters for the quotation picker (pure — tested)
 * ------------------------------------------------------------------------ */

export const FACETS = [
  { key: 'group', label: 'Group', of: (p) => p.category },
  { key: 'product', label: 'Product', of: (p) => p.subCategory },
  { key: 'rating', label: 'Rating', of: (p) => specOf(p, 'Rating') },
  /* No voltage ratio: it is written on the quotation line (round 105). */
  { key: 'winding', label: 'Winding', of: (p) => specOf(p, 'Winding') },
  { key: 'construction', label: 'Construction', of: (p) => specOf(p, 'Construction') },
  { key: 'type', label: 'Type', of: (p) => specOf(p, 'Type') },
];
export function specOf(p, label) {
  return (p.specSheet || []).find((s) => String(s.label).toLowerCase() === label.toLowerCase())?.value || null;
}
const ratingSort = (a, b) => (ratingKva(a) ?? Infinity) - (ratingKva(b) ?? Infinity) || String(a).localeCompare(String(b), 'en', { numeric: true });

/**
 * Each facet's choices given everything selected BEFORE it (so picking
 * "Distribution Transformer" narrows Rating, and Rating narrows Voltage), plus
 * the products matching every selection.
 */
export function narrow(products, selected = {}, q = '') {
  const text = String(q || '').trim().toLowerCase();
  const pool = text ? products.filter((p) => `${p.sku} ${p.name} ${p.category} ${p.subCategory}`.toLowerCase().includes(text)) : products;
  const facets = [];
  let upstream = pool;
  for (const f of FACETS) {
    const counts = new Map();
    for (const p of upstream) { const v = f.of(p); if (v) counts.set(v, (counts.get(v) || 0) + 1); }
    if (counts.size) {
      facets.push({ key: f.key, label: f.label, selected: selected[f.key] || null,
        values: [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => (f.key === 'rating' ? ratingSort(a.value, b.value) : String(a.value).localeCompare(String(b.value), 'en', { numeric: true }))) });
    }
    if (selected[f.key]) upstream = upstream.filter((p) => f.of(p) === selected[f.key]);
  }
  return { facets, products: upstream };
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

/** A product's BOM status, as the BOM screens show it. */
export const BOM_STATES = ['NOT_CREATED', 'DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'OBSOLETE'];

/**
 * Pure: one product's BOM status from all its BOM versions. Tested.
 *
 *   APPROVED          an approved revision exists (the standard one — approved and default — first)
 *   PENDING_APPROVAL  none approved; one is with the approver
 *   DRAFT             none approved or pending; a draft (or a rejected one being reworked)
 *   OBSOLETE          only replaced or cancelled revisions are left
 *   NOT_CREATED       no BOM at all
 *
 * Alongside: the revision in progress (a draft or one waiting for approval), so "v3 approved,
 * v4 waiting" is visible, and the latest version for numbering.
 */
export function bomStateOf(boms = []) {
  const sorted = [...boms].sort((a, b) => Number(b.version || 0) - Number(a.version || 0));
  const brief = (b) => (b ? { _id: b._id, version: b.version, status: b.status, code: b.code, number: b.number, isDefault: Boolean(b.isDefault) } : null);
  const approvedAll = sorted.filter((b) => b.status === 'APPROVED');
  const approved = approvedAll.find((b) => b.isDefault) || approvedAll[0] || null;
  const pending = sorted.find((b) => b.status === 'PENDING_APPROVAL') || null;
  const draft = sorted.find((b) => b.status === 'DRAFT' || b.status === 'REJECTED') || null;
  const status = approved ? 'APPROVED' : pending ? 'PENDING_APPROVAL' : draft ? 'DRAFT' : sorted.length ? 'OBSOLETE' : 'NOT_CREATED';
  return {
    status,
    latest: brief(sorted[0]),
    approved: brief(approved),
    open: brief(pending || draft),
    versions: sorted.length,
  };
}

/**
 * What a BOM can be written for: every product on the Product Master that is active and not
 * retired — draft or active, whether or not "Production builds" is ticked yet (writing its BOM
 * ticks it; services/bomEngineering.js markBuilt) — plus finished-goods items and any item that
 * already has a BOM, so a BOM made before the Product Master existed stays in view. Requiring
 * the flag hid every product imported without it: the BOM picker showed three products of 147.
 */
export async function buildableProducts() {
  const { Item, Bom } = mongoose.models;
  const withBom = Bom ? await Bom.distinct('item') : [];
  const rows = await Item.find({
    isActive: { $ne: false },
    productStatus: { $nin: ['DISCONTINUED', 'OBSOLETE'] },
    $or: [{ isProduct: true }, { type: 'FG' }, { _id: { $in: withBom } }],
  })
    .select('sku name description category subCategory specSheet specifications sellingPrice hsnSac uom tax primaryImage images productStatus isManufactured isProduct type')
    .populate('uom', 'code name').populate('tax', 'code rate').sort({ category: 1, subCategory: 1, sku: 1 }).lean();
  if (!rows.length) return rows;
  const boms = Bom ? await Bom.find({ item: { $in: rows.map((r) => r._id) } }).select('item version status isDefault code number').lean() : [];
  const by = new Map();
  for (const b of boms) by.set(String(b.item), [...(by.get(String(b.item)) || []), b]);
  /* Product Master products first (in catalogue order), then the older finished-goods items. */
  return rows
    .map((r) => ({ ...r, bomState: bomStateOf(by.get(String(r._id)) || []) }))
    .sort((a, b) => Number(Boolean(b.isProduct)) - Number(Boolean(a.isProduct)));
}

export async function quotableProducts() {
  const Item = mongoose.models.Item;
  if (!Item) throw Object.assign(new Error('Item model not loaded.'), { status: 503, expose: true });
  /* Same rule as GET /masters/products: products only, saleable, ACTIVE. */
  return Item.find({ isProduct: true, isSaleable: true, productStatus: 'ACTIVE', isActive: true })
    .select('sku name description category subCategory specSheet specifications sellingPrice hsnSac uom tax primaryImage images')
    .populate('uom', 'code name').populate('tax', 'code rate').sort({ category: 1, subCategory: 1, sku: 1 }).lean();
}

/** The /masters/products row shape (so a quotation line fills exactly as before), plus filter values. */
export function toPickerRow(p) {
  return {
    _id: p._id, sku: p.sku, name: p.name, description: p.description, category: p.category, subCategory: p.subCategory,
    group: groupOf(p).label,
    specs: Object.fromEntries(FACETS.slice(2).map((f) => [f.key, f.of(p)]).filter(([, v]) => v)),
    specifications: p.specifications, specSheet: p.specSheet || [], sellingPrice: p.sellingPrice || 0, hsnSac: p.hsnSac || '',
    uom: p.uom && typeof p.uom === 'object' ? { _id: p.uom._id, code: p.uom.code } : p.uom || null,
    tax: p.tax && typeof p.tax === 'object' ? { _id: p.tax._id, code: p.tax.code, rate: p.tax.rate } : null,
    taxRate: p.tax?.rate ?? null,
    hasImage: Boolean(p.primaryImage || p.images?.length),
    ...(p.bomState !== undefined ? { bom: p.bomState, productStatus: p.productStatus, isManufactured: Boolean(p.isManufactured), isProduct: Boolean(p.isProduct), type: p.type } : {}),
  };
}

/* ------------------------------------------------------------------------ *
 * Groups — the sheets of the NEMR list
 * ------------------------------------------------------------------------ */

export const GROUPS = [
  { letter: 'A', name: 'Transformer' },
  { letter: 'B', name: 'Compact Sub-Station' },
  { letter: 'C', name: 'MV (HT) Panel' },
  { letter: 'D', name: 'LV (LT) Panel' },
  { letter: 'E', name: 'Bus Duct' },
  { letter: 'F', name: 'Medical Equipment' },
  { letter: 'G', name: 'Powder Coating' },
];
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/*
 * How people actually write a group (round 113). The Group field is free text, and it used to be
 * matched only against the exact list names — so "HT Panel" (the shop floor's own name),
 * "LT Panel", "Distribution Transformer" or "Busduct" all fell to "Other": the product dropped off
 * its shop floor, and so did every work order for it. Checked in this order, most specific first,
 * so "Compact Sub-Station with transformer" is a CSS and not a transformer.
 */
const GROUP_WORDS = [
  { letter: 'B', exact: ['css'], has: ['compactsubstation', 'compactsubstn', 'packagesubstation', 'unitsubstation'] },
  { letter: 'C', exact: [], has: ['htpanel', 'mvpanel', 'htswitchgear', 'mvswitchgear', 'htswitchboard', 'mvswitchboard', 'vcbpanel'] },
  { letter: 'D', exact: ['pcc', 'mcc', 'apfc', 'pccpanel', 'mccpanel', 'apfcpanel'], has: ['ltpanel', 'lvpanel', 'ltswitchgear', 'lvswitchgear', 'ltswitchboard', 'lvswitchboard'] },
  { letter: 'E', exact: [], has: ['busduct', 'bustrunking', 'busway'] },
  { letter: 'F', exact: [], has: ['medical'] },
  { letter: 'G', exact: [], has: ['powdercoat'] },
  { letter: 'A', exact: ['dt'], has: ['transformer'] },
];

/** Pure: a group from words ("HT Panel", "Transformers", "C – MV (HT) Panel" …), or null. Tested. */
export function groupFromText(text) {
  const n = norm(text);
  if (!n) return null;
  const named = GROUPS.find((g) => norm(g.name) === n || norm(`${g.name}s`) === n);
  if (named) return named;
  const w = GROUP_WORDS.find((x) => x.exact.includes(n) || x.has.some((h) => n.includes(h)));
  return w ? GROUPS.find((g) => g.letter === w.letter) : null;
}

/** A product's group: from its "Group" spec, else its category (or sub-category); anything else is "Other". */
export function groupOf(p, nationalPlant = null) {
  const tag = specOf(p, 'Group');
  if(nationalPlant && p?.plant && String(p.plant?._id || p.plant)===String(nationalPlant)){
    const k=nationalFloorKey(tag || p.category);
    if(k) return k==='SS' ? {letter:'SS',name:'SS',label:'SS'} : {letter:'CLEAN_ROOM',name:'Clean Room',label:'Clean Room'};
  }
  const letter = /^([A-Z])\b/.exec(String(tag || ''))?.[1];
  const byLetter = GROUPS.find((g) => g.letter === letter);
  const g = byLetter || groupFromText(tag) || groupFromText(p?.category) || groupFromText(p?.subCategory);
  return g ? { letter: g.letter, name: g.name, label: `${g.letter} – ${g.name}` } : { letter: 'Z', name: 'Other', label: 'Other' };
}

/** Every product (any status) for the Product Master screen — not capped at one page. */
export async function masterList() {
  const Item = mongoose.models.Item;
  const rows = await Item.find({ isProduct: true })
    .select('sku name plant category subCategory specSheet isSaleable isManufactured sellingPrice productStatus isActive images datasheets drawings primaryImage hsnSac')
    .populate('primaryImage', 'filename url mimeType').sort({ sku: 1 }).limit(5000).lean();
  const sold = await soldRates();
  const national = (await mongoose.models.Plant.collection.findOne({code:NATIONAL_CODE,isActive:{$ne:false}},{projection:{_id:1}}))?._id;
  return rows.map((r) => ({ ...r, group: groupOf(r,national), sold: sold.get(String(r._id)) || null, specs: Object.fromEntries(FACETS.slice(2).map((f) => [f.key, f.of(r)]).filter(([, v]) => v)) }));
}

/** Per product, from live sales orders: deals, quantity, average and last net rate. */
async function soldRates() {
  const SO = mongoose.models.SalesOrder;
  const out = new Map();
  if (!SO) return out;
  const rows = await SO.aggregate([
    { $match: { status: { $ne: 'CANCELLED' } } },
    { $unwind: '$lines' },
    { $project: { item: '$lines.item', qty: '$lines.quantity', date: { $ifNull: ['$date', '$createdAt'] },
      net: { $multiply: ['$lines.rate', { $subtract: [1, { $divide: [{ $ifNull: ['$lines.discountPct', 0] }, 100] }] }] } } },
    { $sort: { date: -1 } },
    { $group: { _id: '$item', deals: { $sum: 1 }, qty: { $sum: '$qty' }, value: { $sum: { $multiply: ['$qty', '$net'] } }, last: { $first: '$net' }, lastDate: { $first: '$date' }, min: { $min: '$net' }, max: { $max: '$net' } } },
  ]).catch(() => []);
  for (const r of rows) out.set(String(r._id), { deals: r.deals, qty: r.qty, avg: r.qty ? Math.round((r.value / r.qty) * 100) / 100 : null, last: Math.round(r.last * 100) / 100, lastDate: r.lastDate, min: r.min, max: r.max });
  return out;
}

/* ------------------------------------------------------------------------ *
 * Reading the NEMR workbook (the same layout as NEMR_Product_List.xlsx)
 * ------------------------------------------------------------------------ */

export function workbookToData(buffer) {
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer' }); } catch { throw badFile('That file could not be read as an Excel workbook.'); }
  const rowsOf = (name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: null, raw: true });
  const isNum = (v) => typeof v === 'number' || (/^\d+$/.test(String(v ?? '').trim()));
  const str = (v) => (v == null ? '' : String(v).trim());

  const overviewName = wb.SheetNames.find((n) => /product master/i.test(n)) || wb.SheetNames[0];
  const groups = {};
  const overview = [];
  for (const r of rowsOf(overviewName)) {
    if (!/^[A-Z]$/.test(str(r[0])) || !isNum(r[2]) || !str(r[3])) continue;
    groups[str(r[0])] = str(r[1]);
    overview.push({ group: str(r[0]), groupName: str(r[1]), sno: Number(r[2]), product: str(r[3]), remarks: str(r[4]) });
  }
  if (!overview.length) throw badFile('This workbook is not in the NEMR product list layout (sheet "Product Master" with Group, Group Name, S.No, Product Name).');

  const rated = (pattern) => {
    const name = wb.SheetNames.find((n) => pattern.test(n));
    if (!name) return [];
    return rowsOf(name).filter((r) => isNum(r[0]) && str(r[1]) && /VA/i.test(str(r[1])))
      .map((r) => ({ sno: Number(r[0]), rating: str(r[1]), voltageRatio: str(r[2]), winding: str(r[3]), family: str(r[4]) }));
  };
  const sheetRemarks = {};
  for (const [letter, label] of [['B', 'B Compact Sub-Station'], ['C', 'C MV (HT) Panel'], ['D', 'D LV (LT) Panel'], ['E', 'E Bus Duct']]) {
    const name = wb.SheetNames.find((n) => n.trim().startsWith(`${letter} `));
    if (!name) continue;
    sheetRemarks[label] = Object.fromEntries(rowsOf(name).filter((r) => isNum(r[0]) && str(r[1])).map((r) => [str(r[1]), str(r[2])]));
  }
  return {
    source: 'uploaded workbook', groups, overview,
    powerTransformers: rated(/power transformer/i),
    distributionTransformers: rated(/distribution transformer/i),
    sheetRemarks,
  };
}
const badFile = (m) => Object.assign(new Error(m), { status: 400, statusCode: 400, expose: true, code: 'BAD_WORKBOOK' });

/* ------------------------------------------------------------------------ *
 * Import — preview or apply (used by the screen and by the seed script)
 * ------------------------------------------------------------------------ */

/**
 * What makes a listed product usable: on the Product Master, quotable by Sales and
 * buildable by Production, in the status the import was run with. Before, an item
 * that already existed under the code (a plain item, or a product left in draft)
 * only gained the Product Master flag, and every one of them had to be switched on
 * by hand for sales and for production.
 */
const isReady = (i, status) => i.isProduct && i.isSaleable && i.isManufactured && i.isActive !== false
  && (status !== 'ACTIVE' || i.productStatus === 'ACTIVE');
/* A product someone has retired is left as it is. */
const RETIRED = ['DISCONTINUED', 'OBSOLETE'];

/**
 * `move`: a listed code that is a raw material in the Item Master moves into the
 * Product Master only when asked. Left alone, it is listed under `inItemMaster`
 * and skipped — an import never quietly takes a row out of the other master.
 */
export async function importCatalog({ data, apply = false, status = 'ACTIVE', update = false, ready = true, move = false, actor } = {}) {
  const catalog = buildCatalog(data);
  const { Item, Uom, Tax } = mongoose.models;
  const unscoped = { skipPlantScope: true };
  const units = await Uom.find().select('code').lean();
  const nos = ['NOS', 'NO', 'NOS.', 'NUMBER', 'NUMBERS', 'EA', 'PCS', 'SET'].map((c) => units.find((u) => String(u.code).toUpperCase() === c)).find(Boolean);
  if (!nos) throw Object.assign(new Error(`There is no unit "NOS" in the unit master (found: ${units.map((u) => u.code).join(', ') || 'none'}). Add it first.`), { status: 409, expose: true, code: 'NO_UNIT' });
  const gst18 = Tax ? await Tax.findOne({ rate: 18 }).select('code rate').lean() : null;

  const skus = catalog.map((p) => p.sku);
  const existingRows = await Item.find({ sku: { $in: skus } }).select('sku isProduct isSaleable isManufactured isActive productStatus category subCategory specSheet specifications hsnSac tax description').setOptions(unscoped).lean();
  const existing = new Map(existingRows.map((i) => [i.sku, i]));
  const others = await Item.find({ isProduct: true, sku: { $nin: skus } }).select('sku name category productStatus').setOptions(unscoped).lean();

  const groups = {};
  for (const p of catalog) {
    const k = `${p.category} › ${p.subCategory}`;
    groups[k] = groups[k] || { group: p.category, product: p.subCategory, count: 0, new: 0 };
    groups[k].count += 1;
    if (!existing.has(p.sku)) groups[k].new += 1;
  }
  const summary = {
    total: catalog.length, toCreate: catalog.length - existing.size, existing: existing.size,
    notProduct: existingRows.filter((i) => !i.isProduct).length,
    inItemMaster: existingRows.filter((i) => !i.isProduct).map((i) => i.sku),
    move,
    skippedInItemMaster: 0,
    /* Listed codes already here that Sales cannot quote or Production cannot build yet. */
    notReady: existingRows.filter((i) => i.isProduct && !RETIRED.includes(i.productStatus) && !isReady(i, status)).length,
    ready,
    status, unit: nos.code, gst: gst18 ? gst18.rate : null,
    groups: Object.values(groups), others: others.map((o) => ({ sku: o.sku, name: o.name, category: o.category, status: o.productStatus })),
    created: 0, updated: 0, failed: [],
  };
  if (!apply) return summary;
  /* An existing product on a quotation (or its proforma, order inquiry or sales order) is left
     exactly as it is: the import neither refreshes it nor changes its status (round 106). */
  const onQuotation = await (await import('./productVoltageTidy.js')).productsOnQuotations();
  summary.leftOnQuotation = 0;

  for (const p of catalog) {
    try {
      const had = existing.get(p.sku);
      if (had && !had.isProduct && !move) { summary.skippedInItemMaster += 1; continue; }
      if (had && onQuotation.has(String(had._id))) { summary.leftOnQuotation += 1; continue; }
      if (had) {
        const $set = {};
        if (!had.isProduct) $set.isProduct = true; // earlier imports missed the Product Master flag
        /* Ready for sales and production, as a product created by this import would be —
           unless someone has retired it. */
        if (ready && !RETIRED.includes(had.productStatus) && !isReady(had, status)) {
          Object.assign($set, { isProduct: true, isSaleable: true, isManufactured: true, isActive: true, productStatus: status });
        }
        /* A plain item joining the Product Master takes the list's catalogue data where it has none. */
        if (!had.isProduct) {
          for (const [k, v] of Object.entries({ category: p.category, subCategory: p.subCategory, specifications: p.specifications, description: p.specifications, hsnSac: p.hsnSac, tax: gst18?._id })) {
            if (v && !had[k]) $set[k] = v;
          }
          if (!(had.specSheet || []).length && p.specSheet?.length) $set.specSheet = p.specSheet;
        }
        if (update) Object.assign($set, { category: p.category, subCategory: p.subCategory, specSheet: p.specSheet, specifications: p.specifications });
        if (Object.keys($set).length) { await Item.updateOne({ sku: p.sku }, { $set }).setOptions(unscoped); summary.updated += 1; }
        continue;
      }
      await Item.create({
        sku: p.sku, name: p.name, description: p.specifications, category: p.category, subCategory: p.subCategory,
        type: 'FG', uom: nos._id, tax: gst18?._id, hsnSac: p.hsnSac, sellingPrice: 0,
        isProduct: true, isSaleable: true, isManufactured: true, productStatus: status, isActive: true,
        specifications: p.specifications, specSheet: p.specSheet,
      });
      summary.created += 1;
    } catch (err) {
      summary.failed.push({ sku: p.sku, message: err.message });
    }
  }
  try {
    const { recordAudit } = await import('./audit.js');
    await recordAudit({ action: 'CREATE', module: 'inventory', entityType: 'Item', entityNumber: 'NEMR product list', actor, message: `Product list import: ${summary.created} created, ${summary.updated} updated, ${summary.failed.length} failed` });
  } catch { /* audit is best effort */ }
  return summary;
}

/* ------------------------------------------------------------------------ *
 * Status in bulk — e.g. activating an imported group so Sales can quote it
 * ------------------------------------------------------------------------ */

export const PRODUCT_STATUSES = ['DRAFT', 'ACTIVE', 'DISCONTINUED', 'OBSOLETE'];

/** Saleable products still in DRAFT — the picker says how many it is not showing. */
export async function draftCount() {
  return mongoose.models.Item.countDocuments({ isProduct: true, isSaleable: true, productStatus: 'DRAFT', isActive: true });
}

export async function setProductStatus({ ids, status, isSaleable, isManufactured, actor }) {
  const bad = (m) => Object.assign(new Error(m), { status: 400, statusCode: 400, expose: true, code: 'BAD_REQUEST' });
  const flags = {};
  if (typeof isSaleable === 'boolean') flags.isSaleable = isSaleable;
  if (typeof isManufactured === 'boolean') flags.isManufactured = isManufactured;
  if (status == null && Object.keys(flags).length) return setProductFlags({ ids, flags, actor, bad });
  if (!PRODUCT_STATUSES.includes(status)) throw bad(`Status must be one of ${PRODUCT_STATUSES.join(', ')}.`);
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
  if (!list.length) throw bad('Choose at least one product.');
  if (list.length > 2000) throw bad('At most 2000 products at a time.');
  const Item = mongoose.models.Item;
  /* "Make quotable" means quotable: ACTIVE and marked for Sales. The status alone left a product
     that was never marked saleable still off every quotation. */
  const filter = { _id: { $in: list }, isProduct: true, $or: [{ productStatus: { $ne: status } }, ...Object.entries(flags).map(([k, v]) => ({ [k]: { $ne: v } }))] };
  const affected = await Item.find(filter).select('sku').lean();
  if (!affected.length) return { updated: 0, status };
  const $set = { productStatus: status, ...flags };
  if (status === 'ACTIVE') $set.isActive = true;
  const res = await Item.updateMany({ _id: { $in: affected.map((a) => a._id) } }, { $set });
  try {
    const { recordAudit } = await import('./audit.js');
    await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: `${affected.length} products`, actor,
      message: `Product status → ${status}${Object.keys(flags).length ? ` (${Object.entries(flags).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''} for ${affected.length}: ${affected.slice(0, 15).map((a) => a.sku).join(', ')}${affected.length > 15 ? ' …' : ''}` });
  } catch { /* audit is best effort */ }
  return { updated: res.modifiedCount ?? affected.length, status };
}

/** Sales / production flags in bulk, status unchanged — "Production builds" for a whole group. */
async function setProductFlags({ ids, flags, actor, bad }) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
  if (!list.length) throw bad('Choose at least one product.');
  if (list.length > 2000) throw bad('At most 2000 products at a time.');
  const Item = mongoose.models.Item;
  const affected = await Item.find({ _id: { $in: list }, isProduct: true, $or: Object.entries(flags).map(([k, v]) => ({ [k]: { $ne: v } })) }).select('sku').lean();
  if (!affected.length) return { updated: 0, flags };
  const res = await Item.updateMany({ _id: { $in: affected.map((a) => a._id) } }, { $set: flags });
  try {
    const { recordAudit } = await import('./audit.js');
    await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: `${affected.length} products`, actor,
      message: `Product flags ${Object.entries(flags).map(([k, v]) => `${k} → ${v}`).join(', ')} for ${affected.length}: ${affected.slice(0, 15).map((a) => a.sku).join(', ')}${affected.length > 15 ? ' …' : ''}` });
  } catch { /* audit is best effort */ }
  return { updated: res.modifiedCount ?? affected.length, flags };
}

export default { buildableProducts, bomStateOf, BOM_STATES, setProductStatus, draftCount, buildCatalog, narrow, quotableProducts, toPickerRow, ratingKva, transformerHsn, FACETS, specOf, GROUPS, groupOf, masterList, workbookToData, importCatalog };

