import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { catalogueContext } from '../../tenancy/plantScope.js';
import { draftFilter, reviewSheets } from '../../services/designDrafts.js';
import fs from 'node:fs';
import express, { Router } from 'express';
import voltageTidy from '../../services/productVoltageTidy.js';
import multer from 'multer';
import { shopfloorPlantIds } from '../../services/shopfloorPlants.js';
import {
  narrow, quotableProducts, buildableProducts, toPickerRow, FACETS, masterList, workbookToData, importCatalog, setProductStatus, draftCount, BOM_STATES,
} from '../../services/productCatalog.js';

/**
 * /api/product-catalog
 *
 *   GET  /filters?group=&product=&rating=&winding=&construction=&type=&q=
 *        quotation picker: each filter narrowed by the ones before it; saleable ACTIVE products
 *   GET  /master
 *        every product (any status) with its group and filter values — the Product Master screen
 *   POST /status            { ids, status } — e.g. make an imported group quotable (ACTIVE)
 *   POST /import            (multipart, optional "file" = NEMR product list .xlsx)
 *        ?apply=1 to create; without it, a preview. Without a file, the list bundled with Aure.
 */

const bundled = () => JSON.parse(fs.readFileSync(new URL('../../seed/data/nemrProductCatalog.json', import.meta.url), 'utf8'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10 } }).single('file');
const envelope = (data) => ({ data, meta: null, error: null });

export function createProductCatalogRouter({ authenticate, requirePermission, load = quotableProducts, loadBuildable = buildableProducts, list = masterList, drafts = draftCount, setStatus = setProductStatus }) {
  const r = Router();
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  /*
   * ?for=bom — every active, non-retired product with its BOM status, for the BOM editor and
   * the BOM status list. &bomStatus=NOT_CREATED|DRAFT|PENDING_APPROVAL|APPROVED|OBSOLETE narrows
   * it; bomCounts gives the count of each (after the other filters); &limit up to 1000;
   * &master=1 keeps Product Master products only.
   */
  r.get('/filters', authenticate, requirePermission('sales.read', 'inventory.read', 'production.read', 'design.read'), run(async (req, res) => {
    const selected = Object.fromEntries(FACETS.map((f) => [f.key, typeof req.query[f.key] === 'string' && req.query[f.key] ? req.query[f.key].slice(0, 120) : null]).filter(([, v]) => v));
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 60) : '';
    const forBom = req.query.for === 'bom';
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    /* &master=1 (with for=bom): Product Master products only — not the older finished-goods items — for
       choosing an inquiry line's product, which must be on the Product Master (round 67). */
    const [rows, owners] = await Promise.all([forBom ? loadBuildable() : load(), shopfloorPlantIds()]);
    const { facets, products } = narrow(forBom && req.query.master === '1' ? rows.filter((p) => p.isProduct === true) : rows, selected, q);
    if (!forBom) {
      /* Drafts are not quotable; the picker says how many it is leaving out and why. */
      res.json(envelope({ facets, total: products.length, products: products.slice(0, limit).map(p => toPickerRow(p, owners)), drafts: await drafts().catch(() => 0) }));
      return;
    }
    const bomCounts = Object.fromEntries(BOM_STATES.map((st) => [st, 0]));
    for (const p of products) bomCounts[p.bomState?.status || 'NOT_CREATED'] += 1;
    const want = String(req.query.bomStatus || '').toUpperCase();
    const list = BOM_STATES.includes(want) ? products.filter((p) => (p.bomState?.status || 'NOT_CREATED') === want) : products;
    res.json(envelope({
      facets, total: list.length, products: list.slice(0, limit).map(p => toPickerRow(p, owners)), drafts: 0,
      bomCounts, all: products.length, notBuilt: products.filter((p) => !p.isManufactured).length,
    }));
  }));

  r.get('/design-drafts', authenticate, requirePermission('production.read', 'design.read'), run(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const ctx = await catalogueContext();
    if (!ctx?.isLegacy || !ctx.working) return res.json(envelope([]));
    const drafts = await mongoose.connection.collection('bom_design_drafts').find(
      { plant: ctx.legacy, status: 'DESIGN_REVIEW' },
      { projection: { item: 1, sku: 1, origin: 1, warning: 1 } },
    ).toArray();
    const products = await mongoose.models.Item.find({ _id: { $in: drafts.map(d => d.item) } })
      .select('sku plant isActive productStatus isProduct').lean();
    const allowed = new Map(products.filter(p => draftFilter(ctx, p)).map(p => [String(p._id), p.sku]));
    res.json(envelope(drafts.filter(d => allowed.get(String(d.item)) === d.sku)));
  }));

  r.get('/design-drafts/:id', authenticate, requirePermission('production.read', 'design.read'), run(async (req, res) => {
    const missing = () => res.status(404).json({ error: { message: 'Design draft unavailable.' } });
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return missing();
    const product = await mongoose.models.Item.findById(req.params.id)
      .select('sku plant isActive productStatus isProduct').lean();
    const filter = draftFilter(await catalogueContext(), product);
    if (!filter) return missing();
    const drafts = await mongoose.connection.collection('bom_design_drafts').find(filter, {
      projection: { source: 1, 'links.sku': 1, 'links.row': 1, variant: 1, sku: 1, warning: 1, rows: 1, digest: 1, origin: 1 },
    }).sort({ variant: 1 }).toArray();
    res.set('Cache-Control', 'private, no-store');
    if (req.query.exportId !== undefined) {
      const selected = drafts.find(d => String(d._id) === req.query.exportId);
      if (!selected) return missing();
      const book = XLSX.utils.book_new();
      for (const [name, rows] of Object.entries(reviewSheets(selected))) {
        const sheet = XLSX.utils.aoa_to_sheet(rows);
        sheet['!cols'] = (name === 'Review' ? [24, 100] : [64, 14, 12, 32, 10, 44]).map(wch => ({ wch }));
        XLSX.utils.book_append_sheet(book, sheet, name);
      }
      const filename = (product.sku + '-' + selected.variant).replace(/[^a-z0-9-]/gi, '_');
      return res.attachment(filename + '-review.xlsx').send(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
    }
    res.json(envelope(drafts));
  }));

  r.get('/master', authenticate, requirePermission('inventory.read', 'sales.read', 'production.read'), run(async (req, res) => {
    res.json(envelope(await list()));
  }));

  r.post('/import', authenticate, requirePermission('inventory.update', 'admin.update'), run(async (req, res) => {
    if (req.is('multipart/form-data')) {
      await new Promise((resolve, reject) => upload(req, res, (err) => (err ? reject(Object.assign(err, { status: 400, expose: true })) : resolve())));
    }
    const data = req.file?.buffer ? workbookToData(req.file.buffer) : bundled();
    const apply = req.query.apply === '1' || req.body?.apply === 'true';
    const status = String(req.query.status || req.body?.status || 'ACTIVE').toUpperCase() === 'DRAFT' ? 'DRAFT' : 'ACTIVE';
    /* Listed products already on the master are made ready for sales and production too, unless switched off. */
    const ready = String(req.query.ready ?? req.body?.ready ?? 'true') !== 'false';
    /* Codes already in the Item Master move only when the person ticks it. */
    const move = String(req.query.move ?? req.body?.move ?? 'false') === 'true';
    res.json(envelope({ source: req.file ? req.file.originalname : 'NEMR product list (bundled)', ...(await importCatalog({ data, apply, status, ready, move, actor: req.user })) }));
  }));

  /* Bulk status: { ids: [...], status: 'ACTIVE' | 'DRAFT' | 'DISCONTINUED' | 'OBSOLETE' } */
  r.post('/status', authenticate, requirePermission('inventory.update', 'admin.update'), express.json({ limit: '256kb' }), run(async (req, res) => {
    const b = req.body || {};
    const flag = (v) => (typeof v === 'boolean' ? v : undefined);
    res.json(envelope(await setStatus({
      ids: b.ids,
      status: b.status ? String(b.status).toUpperCase() : undefined,
      isSaleable: flag(b.isSaleable),
      isManufactured: flag(b.isManufactured),
      actor: req.user,
    })));
  }));

  /*
   * Voltage ratio off the products already on the master (round 105): it is written on each
   * quotation line now. GET says what would change (renames, products that become the same one and
   * are retired); POST { planId } applies exactly that, or refuses if the master changed since.
   */
  r.get('/voltage-tidy', authenticate, requirePermission('inventory.update', 'admin.update'), run(async (req, res) => {
    res.json(envelope(await voltageTidy.plan()));
  }));
  r.post('/voltage-tidy', authenticate, requirePermission('inventory.update', 'admin.update'), express.json({ limit: '16kb' }), run(async (req, res) => {
    res.json(envelope(await voltageTidy.apply({ planId: req.body?.planId, actor: req.user })));
  }));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[product-catalog]', err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR' } });
  });
  return r;
}

export default createProductCatalogRouter;
