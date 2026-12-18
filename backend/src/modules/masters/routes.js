import mongoose from 'mongoose';
import { nationalCatalogueSelected } from '../../tenancy/plantScope.js';
import { salesProductInput } from '../../services/procurement/upgrade13Policy.js';
import { withTransaction } from '../../config/db.js';
import { recordAudit } from '../../services/audit.js';
import { nextItemCode, previewItemCode } from '../../services/itemCodes.js';
import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import { Item, Customer, Supplier, Bom, Uom, Tax, Warehouse } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest, conflict } from '../../utils/errors.js';
import costing from '../../services/costing.js';
import pm from '../../services/productMaster.js';
import { availableQty } from '../../services/stockService.js';
import { MATERIALS, PRODUCTS, keepCatalogue } from '../../services/catalogues.js';
import { identityOf, catalogueCandidates } from '../../services/comparisons/catalogueIdentity.js';
import { upload } from '../../middleware/upload.js';
import { idempotent } from '../../middleware/idempotency.js';
import supplierIngest from '../../services/supplierIngest.js';
import { protectRegistration, transitionSupplier } from '../../services/supplierRegistration.js';

const router = Router();

/*
 * The item master is also the Product Master.
 *
 * One master with two readers: Sales quotes from it, Production builds from it
 * through an approved BOM. A separate Product collection was considered and
 * rejected — every BOM component, stock balance, quotation line and ledger row
 * already points at Item, so a parallel master would be two records that have
 * to agree, and they drift within a quarter.
 *
 * `isSaleable` and `isManufactured` are the two filters that make it behave as
 * two masters without being two masters.
 */
/* ========================================================================== *
 * Reference lists
 *
 * Units and tax rates live under /admin because that is who maintains them.
 * But every form that touches an item needs to *read* them — the Add Product
 * form, a BOM line, a quotation line — and the people filling those in are not
 * administrators. Pointing those forms at /admin/uoms would swap a 404 for a
 * 403, which is not an improvement.
 *
 * So: read-only, here, behind `inventory.read`. Anyone who can see the item
 * master can see what units exist, which is the weakest possible claim about a
 * list of unit codes. Writing them stays where it was.
 * ========================================================================== */

router.get('/uoms', authenticate, requirePermission('inventory.read', 'sales.read', 'production.read'), asyncHandler(async (req, res) =>
  ok(res, await Uom.find({ isActive: true }).select('code name decimals').sort({ code: 1 }).limit(200).lean())));

router.get('/taxes', authenticate, requirePermission('inventory.read', 'sales.read', 'production.read'), asyncHandler(async (req, res) =>
  ok(res, await Tax.find({ isActive: true }).select('code name rate type').sort({ rate: 1 }).limit(200).lean())));

/*
 * Warehouses, same argument. A storekeeper choosing where to post opening stock
 * needs the list; they are not an administrator and should not need admin.read
 * to see which stores exist. `type` is included because the finished-goods gate
 * depends on it and a picker that hides it makes the wrong choice easy.
 */
/*
 * People, for pickers (lead owner, assignee). Names and e-mail of active users only —
 * nothing a salesperson choosing an owner should not see. The lead form probed
 * /masters/users, /users and /admin/users in turn; the first two did not exist and the
 * third needs admin rights, so every new lead showed "No route" errors and, for
 * anyone but an administrator, an empty Owner list.
 */
router.get('/users', authenticate, requirePermission('sales.read', 'production.read', 'inventory.read', 'purchase.read', 'admin.read'), asyncHandler(async (req, res) =>
  ok(res, await mongoose.model('User').find({ isActive: { $ne: false } }).select('name email designation').sort({ name: 1 }).limit(Math.min(Number(req.query.limit) || 200, 500)).lean())));

/* Departments for pickers (store requisitions, MRO). Read-only; the admin screen still owns edits. */
router.get('/departments', authenticate, requirePermission('inventory.read', 'production.read', 'purchase.read', 'maintenance.read'), asyncHandler(async (req, res) =>
  ok(res, await mongoose.model('Department').find({ isActive: { $ne: false } }).select('code name').sort({ name: 1 }).limit(300).lean())));

router.get('/warehouses', authenticate, requirePermission('inventory.read', 'production.read', 'purchase.read'), asyncHandler(async (req, res) =>
  ok(res, await Warehouse.find({ isActive: true, ...(req.query.type ? { type: { $in: String(req.query.type).split(',') } } : {}) })
    .select('code name type plant isDefault')
    .populate('plant', 'code name')
    .sort({ code: 1 })
    .limit(200)
    .lean())));

/* ----------------------- Raw-material groups ----------------------- */

/* Groups with their item counts (Item Master only) — for the tabs and filters. Before /material-groups/:id. */
router.get('/material-groups/summary', authenticate, requirePermission('inventory.read', 'purchase.read', 'production.read'), asyncHandler(async (req, res) => {
  const [groups, counts, ungrouped] = await Promise.all([
    mongoose.model('MaterialGroup').find({ isActive: { $ne: false } }).sort({ sortOrder: 1, name: 1 }).select('code name codePrefix digits').lean(),
    Item.aggregate([{ $match: { isProduct: { $ne: true }, isActive: { $ne: false }, materialGroup: { $ne: null } } }, { $group: { _id: '$materialGroup', n: { $sum: 1 } } }]),
    Item.countDocuments({ isProduct: { $ne: true }, isActive: { $ne: false }, $or: [{ materialGroup: null }, { materialGroup: { $exists: false } }] }),
  ]);
  const by = new Map(counts.map((c) => [String(c._id), c.n]));
  ok(res, { groups: groups.map((g) => ({ ...g, items: by.get(String(g._id)) || 0 })), ungrouped });
}));

/* The code an item in this group would get next (preview only — nothing is taken). */
/**
 * GST for many items at once — a group, or picked items — from a Tax master.
 * By default only items with no GST yet are touched, so a rate someone set by
 * hand on one item is not overwritten. Audited with the count and the scope.
 */
router.post('/items/bulk-tax', authenticate, requirePermission('inventory.update'), asyncHandler(async (req, res) => {
  const { tax, materialGroup, itemIds, onlyUnset = true, hsnSac } = req.body || {};
  if (!mongoose.isValidObjectId(String(tax || ''))) throw badRequest('Choose the tax (GST rate) to apply.');
  const t = await Tax.findById(tax).select('name code rate').lean();
  if (!t) throw badRequest('That tax does not exist.');
  const filter = { isProduct: { $ne: true } };
  if (Array.isArray(itemIds) && itemIds.length) {
    const ids = itemIds.map(String).filter((x) => mongoose.isValidObjectId(x));
    if (!ids.length) throw badRequest('Pick the items to update.');
    filter._id = { $in: ids.slice(0, 5000) };
  } else if (materialGroup === 'none') {
    filter.$or = [{ materialGroup: null }, { materialGroup: { $exists: false } }];
  } else if (mongoose.isValidObjectId(String(materialGroup || ''))) {
    filter.materialGroup = materialGroup;
  } else {
    throw badRequest('Choose a material group or pick items — GST is not applied to the whole master in one go.');
  }
  if (onlyUnset !== false) filter.$and = [...(filter.$and || []), { $or: [{ tax: null }, { tax: { $exists: false } }] }];
  const $set = { tax: t._id };
  if (hsnSac && String(hsnSac).trim()) $set.hsnSac = String(hsnSac).trim().slice(0, 12);
  const out = await Item.updateMany(filter, { $set });
  const { recordAudit } = await import('../../services/audit.js');
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: 'BULK', actor: req.user,
    message: `GST ${t.name || t.code} (${t.rate}%) set on ${out.modifiedCount} item(s) — ${filter._id ? `${itemIds.length} picked` : `group ${materialGroup}`}${onlyUnset !== false ? ', only where none was set' : ', replacing any set'}${$set.hsnSac ? `, HSN ${$set.hsnSac}` : ''}` });
  ok(res, { matched: out.matchedCount, updated: out.modifiedCount, tax: t });
}));

/**
 * Files many Item Master rows into a material group at once — by default the
 * ones with no group yet, optionally narrowed by text in the code, description
 * or category. Without `apply` it only counts, so the screen can say how many
 * before anything changes. Only the group is set: item codes stay as they are,
 * because they are already on stock ledger rows and documents. Products are
 * never touched. Audited with the count and the scope.
 */
router.post('/items/bulk-group', authenticate, requirePermission('inventory.update'), asyncHandler(async (req, res) => {
  const { materialGroup, from = 'none', q, apply = false } = req.body || {};
  if (!mongoose.isValidObjectId(String(materialGroup || ''))) throw badRequest('Choose the material group to put the items in.');
  const target = await mongoose.model('MaterialGroup').findById(materialGroup).select('code name isActive').lean();
  if (!target || target.isActive === false) throw badRequest('That material group does not exist or is inactive.');
  const filter = { ...MATERIALS };
  if (from === 'none') filter.materialGroup = null;
  else if (mongoose.isValidObjectId(String(from))) {
    if (String(from) === String(materialGroup)) throw badRequest('The items are already in that group.');
    filter.materialGroup = from;
  } else throw badRequest('Say which items: those with no group, or those of one group.');
  const text = String(q || '').trim();
  if (text) {
    const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ sku: rx }, { name: rx }, { category: rx }];
  }
  if (!apply) return ok(res, { matched: await Item.countDocuments(filter), group: target });
  const out = await Item.updateMany(filter, { $set: { materialGroup: target._id, updatedBy: req.user._id } });
  const { recordAudit } = await import('../../services/audit.js');
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: 'BULK', actor: req.user,
    message: `Material group ${target.code} set on ${out.modifiedCount} item(s) — from ${from === 'none' ? 'no group' : `group ${from}`}${text ? `, matching "${text}"` : ''}` });
  ok(res, { matched: out.matchedCount, updated: out.modifiedCount, group: target });
}));

router.get('/items/next-code', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) =>
  ok(res, await previewItemCode(req.query.group))));

router.use('/material-groups', crudRouter({
  model: mongoose.model('MaterialGroup'), module: 'inventory', entityType: 'MaterialGroup',
  searchable: ['code', 'name'], filters: ['isActive'],
}));

/*
 * One Item resource, mounted three ways:
 *
 *   /items           every stock item, both masters — for stock, issue, dispatch and
 *                    quality screens, where a finished transformer and copper strip
 *                    are both things on the shelf
 *   /materials       the Item Master only (raw materials, consumables, spares)
 *   /product-master  the Product Master only
 *
 * The two scoped mounts are enforced here: their lists never return the other
 * master's rows, a read or edit of one is "not found", and a create lands in the
 * master it was sent to whatever the body says. On every mount, an ordinary edit
 * cannot move a row between the masters — that is /items/:id/catalogue below.
 */
// Catalogue identifiers are optional and distinct from the unique ERP SKU.
async function checkItemCatalogue(payload, doc = null) {
  if (!Object.hasOwn(payload, 'catalogueNo') && !Object.hasOwn(payload, 'catalogueMake')) return;
  let id;
  try { id = identityOf({ catalogueNo: payload.catalogueNo ?? doc?.catalogueNo, catalogueMake: payload.catalogueMake ?? doc?.catalogueMake }); }
  catch (e) { throw badRequest(e.message); }
  if (doc && id.catalogueNo === (doc.catalogueNo || '') && id.catalogueMake === (doc.catalogueMake || '')) return;
  if (id.catalogueNo) {
    const query = { catalogueNo: { $exists: true, $ne: '' }, isProduct: (doc?.isProduct ?? payload.isProduct) ? true : { $ne: true } };
    if (doc) query._id = { $ne: doc._id };
    const candidates = await Item.find(query).select('sku catalogueNo catalogueMake').lean();
    const peers = catalogueCandidates(id, candidates);
    if (peers.length) throw conflict(`Catalogue number is already assigned to ${peers.map(x => x.sku).join(', ')}. Verify the manufacturer and use the existing record.`);
  }
  Object.assign(payload, id);
}
const itemResource = ({ scope = null, withExtras = false } = {}) => crudRouter({
  model: Item, module: 'inventory', entityType: 'Item',
  scope,
  searchable: ['sku', 'name', 'category', 'catalogueNo', 'catalogueMake'],
  filters: ['sku', 'type', 'category', 'isActive', 'isProduct', 'isSaleable', 'isManufactured', 'productStatus', 'materialGroup'],
  /* The "No group" tab asks for materialGroup=none: items whose group is not set (null or missing). */
  listFilter: (filter) => {
    if (filter.materialGroup === 'none') filter.materialGroup = null;
    else if (filter.materialGroup && !mongoose.isValidObjectId(String(filter.materialGroup))) throw badRequest('Unknown material group.');
    return filter;
  },
  /*
   * No code typed and a material group chosen → the next code in that group's
   * series (RM-TRF-0550 after RM-TRF-0549). A typed code is kept as it is.
   * Product Master items keep their own codes.
   */
  beforeCreate: async (payload) => {
    await checkItemCatalogue(payload);
    for(const key of ['gtps','videos','technicalDocuments'])delete payload[key];
    if (payload.materialGroup === '') delete payload.materialGroup;
    /* A cleared select sends '' — that means "none", not an id. */
    for (const k of ['tax', 'uom', 'preferredSupplier']) if (payload[k] === '') delete payload[k];
    if (!String(payload.sku || '').trim()) {
      if (payload.isProduct) throw badRequest('Enter the product code.');
      payload.sku = await nextItemCode(payload.materialGroup);
    }
  },
  beforeUpdate: async (doc, body) => {
    keepCatalogue(doc, body);
    await checkItemCatalogue(body, doc);
    for(const key of ['gtps','videos','technicalDocuments'])delete body[key];
    if (body.materialGroup === '') body.materialGroup = null;
    for (const k of ['tax', 'preferredSupplier']) if (body[k] === '') body[k] = null;
    if (body.uom === '') delete body.uom; // the unit is required; a blank select leaves it unchanged
    /*
     * A new unit on an item already on documents goes through "change the unit" (round 112), which
     * carries it to every line of the item in one go — saved here alone, the item would say one unit
     * and its requisitions, orders and stock another. An item on no document yet saves as before.
     */
    if (body.uom && String(body.uom?._id || body.uom) !== String(doc.uom?._id || doc.uom || '')) {
      const { unitInUse } = await import('../../services/itemUnit.js');
      if (await unitInUse(doc._id)) {
        throw conflict(`${doc.sku} is already on documents in its current unit — change the unit with "Change unit everywhere" so every requisition, order and stock line follows.`, { code: 'UNIT_IN_USE' });
      }
    }
    /*
     * Owned elsewhere: the average cost by the stock ledger, the approved suppliers by the supplier-mapping
     * step (procurement, supplierMap permission, audited), the costing stamp by an approved cost sheet.
     * A form that sends them back unchanged is fine; a changed value is refused, not saved.
     */
    const plain = doc.toObject();
    for (const f of ['movingAverageCost', 'approvedSuppliers', 'costedFromBom', 'costedAt', 'costedBy']) {
      if (!Object.hasOwn(body, f)) continue;
      const norm = (v) => JSON.stringify(v ?? null, (k, x) => (x && typeof x === 'object' && x._bsontype === 'ObjectId' ? String(x) : x));
      const same = norm(body[f]) === norm(plain[f]) || (typeof plain[f] === 'number' && Number(body[f]) === plain[f]);
      if (!same) {
        throw badRequest(f === 'approvedSuppliers'
          ? 'Approved suppliers are changed from the supplier\'s Items tab (Purchase → Suppliers), where the approval is recorded.'
          : `${f} is set by ${f === 'movingAverageCost' ? 'stock postings' : 'an approved cost sheet'} — it cannot be edited here.`);
      }
      delete body[f];
    }
  },
  populate: [{ path: 'uom', select: 'code' }, { path: 'tax', select: 'code rate' }, { path: 'materialGroup', select: 'code name' }],
  detailPopulate: [
    { path: 'images', select: 'filename url mimeType size' },
    { path: 'primaryImage', select: 'filename url mimeType' },
    { path: 'datasheets', select: 'filename url mimeType size' },
    { path: 'drawings', select: 'filename url mimeType size' }
  ],
  extend: withExtras ? (r) => {
    r.get('/:id/availability', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) =>
      ok(res, await availableQty(req.params.id, req.query.warehouse))));

    /*
     * Whether production could build this, answered for the sales side.
     *
     * Telling a salesperson at order-entry time that engineering has not
     * approved a BOM yet is worth far more than telling production a week
     * later, when the delivery date is already promised.
     */
    r.get('/:id/production-readiness', authenticate, requirePermission('sales.read', 'production.read'), asyncHandler(async (req, res) =>
      ok(res, await pm.canRaiseWorkOrder(req.params.id))));
  } : undefined,
});

/*
 * Change an item's unit everywhere it is used (round 112): what it would touch, then the change —
 * the item and every document line of it in the old unit, in one transaction, quantities unchanged.
 * For any item (Item Master or Product Master); the same permission as editing the item.
 */
router.get('/items/:id/unit-change', authenticate, requirePermission('inventory.update'), asyncHandler(async (req, res) => {
  const { unitChangePreview } = await import('../../services/itemUnit.js');
  ok(res, await unitChangePreview({ itemId: req.params.id, toUomId: req.query.to }));
}));
router.post('/items/:id/unit-change', authenticate, requirePermission('inventory.update'), idempotent, asyncHandler(async (req, res) => {
  const { changeItemUnit } = await import('../../services/itemUnit.js');
  ok(res, await changeItemUnit({ itemId: req.params.id, toUomId: req.body?.uom, note: req.body?.note, actor: req.user }));
}));

/*
 * Makes out of item names (round 115, services/itemMakeTidy.js): "6A MCB (SIEMENS/SCHNEIDER)" is
 * named "6A MCB", its makes listed on it; duplicates that differ only by the make and are on no
 * document are merged into one. Reviewed first (GET), applied only as reviewed (POST, planId) — the
 * same permission as the Product Master's voltage tidy.
 */
router.get('/items/make-tidy', authenticate, requirePermission('inventory.update', 'admin.update'), asyncHandler(async (req, res) => {
  const t = await import('../../services/itemMakeTidy.js');
  ok(res, req.query.count === '1' ? await t.count() : await t.plan());
}));
router.post('/items/make-tidy', authenticate, requirePermission('inventory.update', 'admin.update'), idempotent, asyncHandler(async (req, res) => {
  const { apply } = await import('../../services/itemMakeTidy.js');
  ok(res, await apply({ planId: req.body?.planId, groups: req.body?.groups, actor: req.user }));
}));

router.use('/items', itemResource({ withExtras: true }));
router.use('/materials', itemResource({
  scope: { filter: MATERIALS, onCreate: (p) => { p.isProduct = false; }, outside: 'Not in the Item Master — products are on the Product Master.' },
}));
router.use('/product-master', itemResource({
  scope: { filter: PRODUCTS, onCreate: (p) => { p.isProduct = true; }, outside: 'Not in the Product Master — raw materials are on the Item Master.' },
}));

/**
 * Moving a row between the two catalogues.
 *
 * Needed because the edges are real and they move. A copper lug carried as a
 * raw material for two years starts being sold as a spare, and the answer is
 * not to create a duplicate row — that would split its stock, its history and
 * its cost. It is the same physical thing; it has simply joined the catalogue.
 *
 * Demoting is deliberately narrower: a product with a BOM, stock movement or a
 * quotation behind it is refused, because removing it from the Product Master
 * would hide a row other documents still refer to.
 */
router.post('/items/:id/catalogue', authenticate, requirePermission('inventory.update'), asyncHandler(async (req, res) => {
  const item = await Item.findById(req.params.id);
  if (!item) throw badRequest('No such item.');

  const wantsProduct = req.body.isProduct !== false;

  if (!wantsProduct) {
    const boms = await Bom.countDocuments({ item: item._id });
    if (boms > 0) {
      throw badRequest(
        `${item.sku} has ${boms} bill${boms === 1 ? '' : 's'} of materials behind it. ` +
        'Removing it from the Product Master would hide a row production still builds against.'
      );
    }
    if (item.isSaleable) {
      throw badRequest(
        `${item.sku} is still marked saleable. Turn that off first — a quotable row that is not in ` +
        'the Product Master is a row Sales can put on a document but nobody can find.'
      );
    }
  }

  item.isProduct = wantsProduct;
  if (wantsProduct && !item.productStatus) item.productStatus = 'DRAFT';
  item.updatedBy = req.user._id;
  await item.save();

  ok(res, { _id: item._id, sku: item.sku, isProduct: item.isProduct });
}));

/* ========================================================================== *
 * A product, in full
 *
 * The list answers "which products"; this answers "what is this one". One call
 * rather than four, because the detail screen needs the item, its BOMs, its
 * documents and its production readiness together — and four sequential
 * round-trips is four chances to render half a page.
 * ========================================================================== */
router.get('/products/:id', authenticate, requirePermission('inventory.read', 'sales.read'), asyncHandler(async (req, res) => {
  const product = await Item.findById(req.params.id)
    .populate('uom', 'code name')
    .populate('tax', 'code rate')
    .populate('primaryImage', 'filename url mimeType')
    .populate('images', 'filename url mimeType size')
    .populate('datasheets', 'filename url mimeType size createdAt')
    .populate('drawings', 'filename url mimeType size createdAt')
    .lean();
  if (!product) throw badRequest('No such product on the master.');

  /* Every BOM, not just the active one. An engineer opening this page wants to
     see the chain — what is live, what is in draft, what was superseded — and
     hiding the history makes the page look like the product has only ever had
     one bill of materials. */
  const boms = await Bom.find({ item: product._id })
    .select('code version status isDefault effectiveFrom changeReason components operations estimatedMaterialCost estimatedOperationCost supersedesVersion activatedAt createdAt')
    .populate('activatedBy', 'name')
    .sort({ version: -1 })
    .lean();

  const active = boms.find((b) => b.status === 'APPROVED' && b.isDefault) || null;

  ok(res, {
    product,
    boms: boms.map((b) => ({ ...b, componentCount: b.components?.length || 0, components: undefined, operations: undefined })),
    activeBom: active ? { ...active, componentCount: active.components?.length || 0 } : null,
    readiness: await pm.canRaiseWorkOrder(product._id)
  });
}));

/* ---------------------------- Costing & pricing ---------------------------- *
 * Addressed by product rather than by BOM, because that is how the person
 * asking thinks about it: they want to know what this transformer costs, not
 * what BOM-114 v3 costs. The service resolves the active BOM itself.
 * -------------------------------------------------------------------------- */

router.post('/products/:id/cost-sheet', authenticate, requirePermission('production.read', 'sales.read'), asyncHandler(async (req, res) =>
  ok(res, await costing.buildCostSheet({
    item: req.params.id,
    quantity: Number(req.body.quantity) || 1,
    additional: req.body.additional || [],
    marginPct: req.body.marginPct
  }))));

/*
 * The one write, and the moment a cost becomes a price. `production.approve`:
 * what a product sells for is a management decision, not a calculation anyone
 * who can open the screen should be able to save.
 */
router.post('/products/:id/cost-sheet/apply', authenticate, requirePermission('production.approve'), asyncHandler(async (req, res) => {
  const sheet = await costing.buildCostSheet({
    item: req.params.id,
    quantity: Number(req.body.quantity) || 1,
    additional: req.body.additional || [],
    marginPct: req.body.marginPct
  });
  ok(res, await costing.applyCostSheet({ sheet, actor: req.user, reason: req.body.reason }));
}));

/**
 * The Product Master as Sales sees it: saleable, active, nothing else.
 *
 * A dedicated endpoint rather than a filter the client remembers to apply,
 * because the one time it is forgotten a raw material appears in a quotation
 * picker, and a picker that shows something the server will refuse is worse
 * than one that shows nothing.
 */
router.get('/products', authenticate, requirePermission('sales.read', 'inventory.read'), asyncHandler(async (req, res) => {
  /* The quotation picker: products only, and only the ones that may be quoted. */
  const filter = { isActive: true, isProduct: true, isSaleable: true, productStatus: { $in: ['ACTIVE'] } };
  if (req.query.category) filter.category = req.query.category;
  if (req.query.search || req.query.q) {
    const rx = new RegExp(String(req.query.search || req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ sku: rx }, { name: rx }, { category: rx }];
  }

  const rows = await Item.find(filter)
    .select('sku name description specifications specSheet category subCategory uom tax hsnSac sellingPrice primaryImage images isManufactured updatedAt')
    .populate('uom', 'code name')
    .populate('tax', 'code rate')
    .populate('primaryImage', 'filename url mimeType')
    .sort({ name: 1 })
    .limit(Math.min(Number(req.query.limit) || 100, 300))
    .lean();

  ok(res, rows, { count: rows.length });
}));

router.get('/national-catalogue',authenticate,requirePermission('sales.read','inventory.read','production.read'),asyncHandler(async(req,res)=>ok(res,{enabled:await nationalCatalogueSelected()})));

// Sales commercial catalogue: narrow projection and create-only permission. Same Item identity.
router.get('/sales-products',authenticate,requirePermission('sales.read'),asyncHandler(async(req,res)=>{
 const page=Math.max(1,Math.min(100000,Math.floor(Number(req.query.page)||1))),limit=25;
 const q={isProduct:true};if(req.query.search){const rx = new RegExp(String(req.query.search).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');q.$or=[{sku:rx},{name:rx},{category:rx}];}
 const [rows,total]=await Promise.all([Item.find(q).select('sku name category subCategory uom tax hsnSac sellingPrice isSaleable isManufactured productStatus isActive').populate('uom','code').populate('tax','code rate').sort({name:1,_id:1}).skip((page-1)*limit).limit(limit).lean(),Item.countDocuments(q)]);
 ok(res,rows,{page,limit,total,pages:Math.max(1,Math.ceil(total/limit))});
}));
router.post('/sales-products',authenticate,requirePermission('sales.create'),idempotent,asyncHandler(async(req,res)=>{
 let payload;try{payload=salesProductInput(req.body||{});}catch(e){throw badRequest(e.message);}
 if(req.body?.type==='SERVICE'){if(!await nationalCatalogueSelected() || req.body.isManufactured!==false)throw badRequest('Civil service products require the selected National plant and non-manufactured status.');payload.type='SERVICE';}
 // Do not let this route edit or reclassify existing stock or assign protected fields.
 const [uom,tax]=await Promise.all([Uom.exists({_id:payload.uom,isActive:true}),Tax.exists({_id:payload.tax,isActive:true})]);
 if(!uom||!tax)throw badRequest('Choose an active unit and tax rate.');
 try{
 const result=await withTransaction(async session=>{
  if(await Item.exists({sku:payload.sku}).session(session))throw conflict('This product code already exists in the Item or Product Master. Use the existing record.');
  const [doc]=await Item.create([{...payload,createdBy:req.user._id,updatedBy:req.user._id}],{session});
  await recordAudit({action:'CREATE',module:'sales',entityType:'Item',entityId:doc._id,entityNumber:doc.sku,actor:req.user,message:'Commercial product created in Sales Product Master; no BOM or stock approved.'},session);
  return {_id:doc._id,sku:doc.sku,name:doc.name};
 });
 ok(res,result);
 }catch(e){if(e?.code===11000)throw conflict('This product code already exists. Search for it in the Product Master.');throw e;}
}));

router.use('/customers', crudRouter({
  model: Customer, module: 'sales', entityType: 'Customer',
  searchable: ['code', 'name', 'gstin', 'email'], filters: ['isActive', 'creditHold']
}));

/* ========================================================================== *
 * Suppliers from Excel (services/supplierIngest.js)
 *
 * Preview first — every row cleaned and matched, nothing written — then import. The old
 * system's export is read as it is. Suppliers already in the ERP are matched on GSTIN and only
 * their blank fields are filled, so uploading the same file twice changes nothing.
 * Registered before the CRUD router so /suppliers/import is not read as a supplier id.
 * ========================================================================== */
const supplierSheet = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err) return next(badRequest(err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large.' : err.message));
  if (!req.file?.buffer) return next(badRequest('Attach the supplier spreadsheet as `file`.'));
  if (!/\.(xlsx|xlsm|xls|csv)$/i.test(req.file.originalname || '')) return next(badRequest(`"${req.file.originalname}" is not a spreadsheet. Save it as .xlsx and try again.`));
  return next();
});

router.get('/suppliers/import/template', authenticate, requirePermission('purchase.create'), asyncHandler(async (req, res) => {
  const buffer = supplierIngest.templateWorkbook();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="supplier-import-template.xlsx"');
  res.end(buffer);
}));

router.post('/suppliers/import/preview', authenticate, requirePermission('purchase.create'), supplierSheet, asyncHandler(async (req, res) =>
  ok(res, await supplierIngest.previewSuppliers({ buffer: req.file.buffer, sheet: req.body?.sheet || undefined }))));

router.post('/suppliers/import', authenticate, requirePermission('purchase.create'), supplierSheet, idempotent, asyncHandler(async (req, res) =>
  ok(res, await supplierIngest.commitSuppliers({ buffer: req.file.buffer, sheet: req.body?.sheet || undefined, actor: req.user, sourceFilename: req.file.originalname }))));

router.post('/suppliers/:id/registration-document',authenticate,requirePermission('purchase.update','purchase.create'),upload.single('file'),asyncHandler(async(req,res)=>{const s=await Supplier.findById(req.params.id);if(!s)throw badRequest('Supplier not found.');if(['APPROVED','SUBMITTED','BLOCKED'].includes(s.registrationStatus))throw conflict('Return registration to draft before adding documents.');if(!req.file)throw badRequest('Attach a registration document.');const {store}=await import('../../services/salesFiles.js');const asset=await store({buffer:req.file.buffer,filename:req.file.originalname,mimeType:req.file.mimetype,size:req.file.size,category:'purchase',entityType:'Supplier',entityId:s._id,uploadedBy:req.user._id});const out=await Supplier.updateOne({_id:s._id,registrationStatus:s.registrationStatus||null},{$addToSet:{attachments:asset._id}});if(!out.matchedCount)throw conflict('Registration state changed; refresh.');await recordAudit({action:'UPLOAD',module:'purchase',entityType:'Supplier',entityId:s._id,entityNumber:s.code,actor:req.user,message:'Supplier registration document attached'});ok(res,{file:asset._id});}));
router.post('/suppliers/:id/registration', authenticate, requirePermission('purchase.update','purchase.approve','purchase.create'), asyncHandler(async(req,res)=>ok(res,await transitionSupplier({id:req.params.id,action:req.body?.action,note:req.body?.note,actor:req.user}))));
router.use('/suppliers', crudRouter({
  model: Supplier, module: 'purchase', entityType: 'Supplier',
  searchable: ['code', 'name', 'gstin', 'email', 'city', 'pan'], filters: ['isActive', 'msmeCategory', 'tdsSection', 'buyerName','registrationStatus'],
  /* The form's save: GSTIN checked when changed, state code and PAN read from it, IFSC checked. */
  beforeCreate: async (payload) => { protectRegistration(payload); supplierIngest.normaliseSupplier(payload); await gstinFree(payload.gstin); },
  beforeUpdate: async (existing, body) => {
    protectRegistration(body);
    if(existing.registrationStatus==='APPROVED'&&['name','gstin','pan','registrationCategories','attachments'].some(k=>Object.hasOwn(body,k)&&JSON.stringify(body[k])!==JSON.stringify(existing[k])))throw conflict('Block and return registration to draft before changing approved registration details.');
    supplierIngest.normaliseSupplier(body, existing);
    if (body.gstin && body.gstin !== String(existing.gstin || '').toUpperCase()) await gstinFree(body.gstin, existing._id);
  },
}));

/* One supplier per GSTIN: a second one is nearly always the same party entered twice. */
async function gstinFree(gstin, selfId = null) {
  if (!gstin) return;
  const twin = await Supplier.findOne({ gstin, ...(selfId ? { _id: { $ne: selfId } } : {}) }).select('code name').lean();
  if (twin) throw conflict(`GSTIN ${gstin} is already ${twin.name} (${twin.code}) — open that supplier instead of adding it again.`);
}

export default router;

